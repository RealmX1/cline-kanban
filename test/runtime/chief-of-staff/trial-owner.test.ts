import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { submittedPromptSha256 } from "../../../src/agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import {
	readBacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { createBacklogTaskStartReadinessRecovery } from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-recovery";
import { type Credential, openDatabase } from "../../../src/chair/grant";
import { LocalControl } from "../../../src/chair/local";
import { type ChairAdministration, installChair } from "../../../src/chair/owner";
import { CHAIR_SCHEMA_VERSION } from "../../../src/chair/protocol";
import { AlreadyLaunchedWithoutBinding, trialSettings } from "../../../src/chair/trial-owner";
import { deliveryStatus } from "../../../src/chair/trial-owner-deliveries";
import {
	assertDirectTrialStart,
	assertTrialHandedPrompt,
	localTrialSources,
	trialDependency,
	trialPrompt,
} from "../../../src/chair/trial-start";
import { previewStorage } from "../../../src/chief-of-staff/board-port";
import { runtimeBoardCardSchema } from "../../../src/core/api-contract";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { enqueueAgentIdleGatedProgrammaticInjectionIntoQueue } from "../../../src/state/enqueue-agent-idle-gated-programmatic-injection-into-prompt-delivery-queue";
import { createTaskConversationSessionOperationStore } from "../../../src/task-conversation-sessions/task-conversation-session-operation-store";
import {
	formatDecisionReference,
	loadDecisionLedger,
	reviseDecision,
} from "../../../src/user-intent-records/decision-ledger";
import { createRecordsStorage, writeJsonFileAtomic } from "../../../src/user-intent-records/records-storage";
import {
	appendRevisionNotificationRecords,
	buildMissingNotifications,
	formatRevisionNotificationMessage,
	loadRevisionNotifications,
} from "../../../src/user-intent-records/revision-notifications";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
	declareTaskUtteranceQuoteDependencies,
	findPendingDecisionChanges,
	loadTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex, sha256Hex } from "../../../src/user-intent-records/utterance-index";

const source = vi.hoisted(() => ({ read: vi.fn(), board: vi.fn(), workspace: vi.fn(), state: vi.fn() }));
vi.mock(
	"../../../src/inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation",
	() => ({
		readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture: source.read,
	}),
);
vi.mock("../../../src/state/workspace-state", () => ({
	loadWorkspaceBoardById: source.board,
	loadPersistedWorkspaceStateById: source.state,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe: source.workspace,
	getWorkspaceDirectoryPath: () => join(root, "state"),
	getWorkspacesRootPath: () => root,
}));
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
let root: string;
const task = { workspaceId: "studio", taskId: "proof", taskCreatedAt: Date.now() - 60000 };
const creator = { workspaceId: "studio", taskId: "editor", taskCreatedAt: 1 };
const card = runtimeBoardCardSchema.parse({
	id: task.taskId,
	agentId: "codex",
	title: "试印",
	prompt: "校对目录。",
	baseRef: "main",
	startInPlanMode: false,
	createdAt: task.taskCreatedAt,
	updatedAt: task.taskCreatedAt,
});
const evidence = { decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" as const } };
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "one-card-"));
	for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "ledger"));
	vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", join(root, "intent"));
	const board = { columns: [{ id: "backlog", cards: [card] }] };
	source.board.mockResolvedValue(board);
	source.workspace.mockResolvedValue({ workspaceId: task.workspaceId, repoPath: root });
	source.state.mockResolvedValue({ board, sessions: {} });
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function fixture(enqueue: Parameters<typeof installChair>[1] = async () => {}) {
	const ready = vi.fn<(admin: ChairAdministration) => void>();
	let active: string | null = null;
	const host = vi.fn(async () => true);
	const serialize = async <T>(fn: () => Promise<T>) => fn();
	const instanceId = (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
	const options = {
		task: { ...task, instanceId },
		creator: { ...creator, instanceId },
		isCurrent: (id: string) => id === active,
		hostingReady: host,
		serialize,
		live: () => null,
	};
	const api = await installChair({ workspaceId: task.workspaceId, ready, trial: options }, enqueue);
	const admin = ready.mock.calls[0][0];
	const trial = api.trial;
	if (!trial) throw Error("试用未装配");
	const origin = {
		recordState: "recorded",
		migrationHistory: [],
		creationOriginSource: "owning_kanban_instance_ledger",
		creator: { creatorCategory: "agent" },
		creationKanbanInstance: {
			persistentKanbanInstanceId: admin.instanceId,
			verification: "recorded_by_owning_kanban_instance_ledger",
		},
		derivationSource: {
			derivationKind: "created_by_acting_work_unit",
			provenanceRelationId: "source",
			derivedFromWorkUnit: {
				workUnitType: "kanban_board_card",
				workspaceId: creator.workspaceId,
				taskId: creator.taskId,
				taskIncarnationCreatedAtEpochMs: creator.taskCreatedAt,
			},
		},
	};
	source.read.mockResolvedValue(origin);
	const save = vi.fn<(proof: Credential) => void>();
	admin.replace("host", null, save);
	const proof = save.mock.calls[0][0];
	active = proof.grant;
	const input = {
		delegationId: randomUUID(),
		fingerprint: trialSettings(card),
		reference: "D-abcd@1",
		initialReceived: vi.fn(async () => true),
		initialPromptSha256: "",
	};
	const stop = () => {
		active = null;
	};
	const renew = () => {
		admin.revoke(proof.grant);
		admin.replace("host", null, save);
		const fresh = save.mock.calls[1][0];
		active = fresh.grant;
		return fresh;
	};
	return { api, admin, trial, proof, input, stop, host, origin, renew };
}

it("只接本人预览的本地原卡，主来源、独立托管、题面与代次都要吻合", async () => {
	const { trial, host, proof, input, origin, api } = await fixture();
	host.mockResolvedValueOnce(false);
	await expect(trial.preview()).rejects.toThrow("独立终端");
	for (const bad of [
		{ ...origin, recordState: "unavailable" },
		{ ...origin, creator: { creatorCategory: "kanban_system_on_behalf" } },
		{ ...origin, derivationSource: { ...origin.derivationSource, derivationKind: "forked_conversation_session" } },
		{
			...origin,
			derivationSource: {
				...origin.derivationSource,
				derivedFromWorkUnit: { ...origin.derivationSource.derivedFromWorkUnit, taskIncarnationCreatedAtEpochMs: 6 },
			},
		},
	]) {
		source.read.mockResolvedValueOnce(bad);
		await expect(trial.preview()).rejects.toThrow("直接创建");
	}
	const preview = await trial.preview();
	expect(preview).toMatchObject({ started: false, fingerprint: input.fingerprint });
	source.state.mockResolvedValueOnce({
		board: { columns: [{ id: "backlog", cards: [{ ...card, prompt: "换题" }] }] },
		sessions: {},
	});
	await expect(trial.attach(proof, input)).rejects.toThrow();
	expect(await api.isManaged(task.workspaceId, task.taskId)).toBe(false);
	await trial.attach(proof, input);
	expect(await api.isManaged(task.workspaceId, task.taskId)).toBe(true);
	expect(() => trial.assertStart(task.workspaceId, task.taskId)).toThrow();
	expect(() => api.authenticate(Buffer.from(JSON.stringify(proof)).toString("base64url"))).toThrow();
	const start = {
		version: CHAIR_SCHEMA_VERSION,
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		createdAt: task.taskCreatedAt,
		kind: "start",
		operationId: randomUUID(),
		delegationId: input.delegationId,
		references: [input.reference],
	} as const;
	expect(() => trial.guard(proof, { ...start, createdAt: 9, references: [input.reference] })).toThrow();
	expect(() =>
		trial.guard(proof, { ...start, kind: "reissue", from: input.reference, to: "D-abcd@2", prompt: "改写" }),
	).toThrow();
});

it("结束与待完成的接管竞争，迟到的预览没有写入资格", async () => {
	const { trial, proof, input, host, api } = await fixture();
	const entered = deferred<void>();
	const wait = deferred<boolean>();
	host.mockImplementationOnce(() => {
		entered.resolve();
		return wait.promise;
	});
	const attach = trial.attach(proof, input);
	await entered.promise;
	await trial.finish();
	wait.resolve(true);
	await expect(attach).rejects.toThrow();
	expect(await api.isManaged(task.workspaceId, task.taskId)).toBe(false);
});

it("首启拒绝延迟发送、已有会话和需要启动前复核的卡", async () => {
	const { trial } = await fixture();
	for (const choice of [
		{ startInPlanMode: true },
		{ parentSessionId: "old-thread" },
		{ backlogTaskStartReadinessConditionsText: "等待确认" },
	]) {
		source.state.mockResolvedValueOnce({
			board: { columns: [{ id: "backlog", cards: [{ ...card, ...choice }] }] },
			sessions: {},
		});
		await expect(trial.preview()).rejects.toThrow(/计划|已有会话|复核/u);
	}
	expect(() => assertDirectTrialStart({ ...card, createdAt: Date.now() - 86_400_000 })).toThrow("24 小时");
});

it("已启动且无绑定的卡仍拒绝预览和签发，首启不明和已有绑定不归入只问答", async () => {
	const { trial, proof, input } = await fixture();
	const state = (started: boolean) => ({
		board: {
			columns: [
				{
					id: "in_progress",
					cards: [started ? { ...card, mostRecentlyLaunchedAgentSessionAgentId: "codex" } : card],
				},
			],
		},
		sessions: {},
	});
	source.state.mockResolvedValueOnce(state(false));
	const unknown = await trial.preview().catch((error) => error);
	expect(unknown).toMatchObject({ message: "首启情况未核实，不能重复启动。" });
	expect(unknown).not.toBeInstanceOf(AlreadyLaunchedWithoutBinding);
	source.state.mockResolvedValueOnce(state(true)).mockResolvedValueOnce(state(true));
	await expect(trial.preview()).rejects.toBeInstanceOf(AlreadyLaunchedWithoutBinding);
	await expect(trial.attach(proof, input)).rejects.toBeInstanceOf(AlreadyLaunchedWithoutBinding);
	expect(trial.attached()).toBe(false);
	await trial.attach(proof, input);
	source.state.mockResolvedValueOnce(state(true));
	const managed = await trial.preview().catch((error) => error);
	expect(managed).toMatchObject({ message: "首启情况未核实，不能重复启动。" });
	expect(managed).not.toBeInstanceOf(AlreadyLaunchedWithoutBinding);
});

it("明确停止的卡保留原来的拒绝原因，不用成功启动史替代", async () => {
	const { trial } = await fixture();
	const scope = { workspaceId: task.workspaceId, workspacePath: root };
	await createTaskConversationSessionOperationStore().recordExplicitStopMarkers(scope, [task.taskId]);
	source.state.mockResolvedValue({
		board: {
			columns: [{ id: "in_progress", cards: [{ ...card, mostRecentlyLaunchedAgentSessionAgentId: "codex" }] }],
		},
		sessions: {},
	});
	await expect(trial.preview()).rejects.toThrow("这张卡已停止");
});

it("首轮只加当前引用与全文，完整附件保留，不能截短、夹入受限信息或漏附件", async () => {
	const { trial, proof, input } = await fixture();
	const image = { id: "image", name: "book.png", mimeType: "image/png", data: "YWJj" };
	const withImage = { ...card, images: [image] };
	source.state.mockResolvedValue({ board: { columns: [{ id: "backlog", cards: [withImage] }] }, sessions: {} });
	const selected = await trial.preview();
	const requirement = "改成只检查日期。\n对照两份样书，不改原文件。";
	const text = trialPrompt(selected, input.reference, requirement);
	input.fingerprint = selected.fingerprint;
	input.initialPromptSha256 = submittedPromptSha256(text);
	await trial.attach(proof, input);
	expect(trial.prepareStart(withImage, input.reference, requirement)).toBe(text);
	expect(() => trial.prepareStart(withImage, input.reference, requirement.slice(0, -1))).toThrow("确认");
	expect(text).toContain(requirement);
	expect(text).toContain(`## 全局 Agent 试用的现行要求\n依据 ${input.reference}\n`);
	expect(text).toContain(input.reference);
	expect(text).toContain(card.prompt);
	expect(withImage.images).toEqual([image]);
	const wrapped = `Attached reference images:\n1. /temporary/book.png (book.png)\n\nTask:\n${text}`;
	expect(() => assertTrialHandedPrompt(wrapped, text, 1)).not.toThrow();
	expect(() => assertTrialHandedPrompt(text, text, 1)).toThrow("不符");
	expect(() => assertTrialHandedPrompt(wrapped.replace(requirement, ""), text, 1)).toThrow("不符");
	expect(() => assertTrialHandedPrompt(wrapped.replace("temporary", "usage-limit"), text, 1)).toThrow("不能发");
	expect(() => trialPrompt(selected, input.reference, "这".repeat(34000))).toThrow("太长");
	expect(() =>
		trialPrompt({ ...selected, imageNames: ["rate-limit-exceeded"] }, input.reference, requirement),
	).toThrow("不能发");
	expect(() => trialPrompt({ ...selected, prompt: "usage" }, input.reference, "limit")).toThrow("不能发");
});

it("只允许空依据或预登记的专属同版决定，其他会话的终端来源不以主机显示名识别", async () => {
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await previewStorage(root, "here");
	await board.record({
		text: "检查日期。",
		inputId: randomUUID(),
		browserSessionId: "local",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	const { utterances } = await loadUtteranceIndex(storage);
	const current = localTrialSources(utterances, "here");
	expect(current.some((u) => u.agent === "browser")).toBe(true);
	const other = localTrialSources(utterances, "elsewhere");
	expect(other.some((u) => u.agent === "browser")).toBe(false);
	expect(other.some((u) => u.device === "合成样例")).toBe(true);
	const ledger = await loadDecisionLedger(storage, current);
	const first = ledger.decisions[0];
	const ref = { decisionId: first.decisionId, version: 1 };
	const target = { ...task, instanceId: "here" };
	expect(
		trialDependency({ instanceId: "here", records: await loadTaskDecisionDependencies(storage) }, target, null, true),
	).toBeNull();
	await declareTaskDecisionDependencies(storage, ledger, task, [first.versions[0].reference]);
	const records = { instanceId: "here", records: await loadTaskDecisionDependencies(storage) };
	expect(trialDependency(records, target, ref, true)).toMatchObject(ref);
	expect(() => trialDependency(records, target, null, true)).toThrow("其他工作依据");
	expect(() => trialDependency(records, target, { ...ref, version: 2 }, true)).toThrow("没有答复");
	expect(trialDependency(records, target, { ...ref, version: 2 }, false)).toMatchObject(ref);
	expect(() => trialDependency(records, { ...target, taskId: "other" }, ref, true)).toThrow("别的工作");
	expect(() => trialDependency(records, { ...target, workspaceId: "elsewhere" }, ref, true)).toThrow("别的工作");
	expect(() => trialDependency(records, { ...target, instanceId: "elsewhere" }, ref, true)).toThrow("所属实例");
	const source = other[0];
	await declareTaskUtteranceQuoteDependencies(
		storage,
		utterances,
		task,
		[{ utteranceId: source.utteranceId, quoteText: source.text }],
		() => null,
	);
	const withQuote = await loadTaskDecisionDependencies(storage);
	expect(() => trialDependency({ instanceId: "here", records: withQuote }, target, ref, true)).toThrow("独立的原话");
});

it.each(["suspend-first", "finish-first"])("首启等待期间 %s，随时解管，旧任不得再次拉起", async (order) => {
	const { trial, proof, input, api, admin, stop } = await fixture();
	const storage = createRecordsStorage(join(root, "intent"));
	await previewStorage(root);
	const ledger = await loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	input.reference = ledger.decisions[0].versions[0].reference;
	const expected = trialPrompt(card, input.reference, ledger.decisions[0].versions[0].content);
	input.initialPromptSha256 = submittedPromptSha256(expected);
	await trial.attach(proof, input);
	const entered = deferred<void>();
	const release = deferred<void>();
	const op = randomUUID();
	const launch = vi.fn();
	const ctx = {
		kanbanRequestOriginActorEvidence: evidence,
		taskCardActionApi: {
			updateTaskCardFieldValues: async () => {
				throw Error("禁改题");
			},
			startTaskCardAgentSessionMovingItIntoInProgress: async () => {
				const first = trial.assertStart(task.workspaceId, task.taskId, op, card);
				expect(first?.prompt).toBe(expected);
				expect(first?.prompt).toContain(input.reference);
				expect(first?.prompt).toContain(ledger.decisions[0].versions[0].content);
				expect(first?.prompt).toContain("校对目录。");
				expect(card.prompt).toBe("校对目录。");
				expect(() => first?.checkHanded(card.prompt)).toThrow("不符");
				expect(() => first?.checkHanded(expected)).not.toThrow();
				entered.resolve();
				await release.promise;
				trial.assertStart(task.workspaceId, task.taskId, op, card);
				launch();
				throw Error("不应启动");
			},
		},
		runtimeApi: {
			enqueueAgentIdleGatedProgrammaticTaskChatMessage: async () => {
				throw Error("禁派送");
			},
		},
	};
	const basis = {
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		createdAt: task.taskCreatedAt,
		delegationId: input.delegationId,
		version: CHAIR_SCHEMA_VERSION as typeof CHAIR_SCHEMA_VERSION,
		references: [input.reference],
	};
	const scope = { workspaceId: task.workspaceId, workspacePath: root };
	const writer = api.authorized(proof);
	await writer.write(ctx, scope, { ...basis, operationId: randomUUID(), kind: "register" });
	const starting = writer.write(ctx, scope, { ...basis, operationId: op, kind: "start" });
	await Promise.race([entered.promise, starting]);
	expect(() => trial.assertStart(task.workspaceId, task.taskId, op, { ...card, title: "另一本书" })).toThrow();
	stop();
	admin.revoke(proof.grant);
	await Promise.all(order === "finish-first" ? [trial.finish(), trial.suspend()] : [trial.suspend(), trial.finish()]);
	expect(await api.isManaged(task.workspaceId, task.taskId)).toBe(false);
	trial.assertStart(task.workspaceId, task.taskId);
	release.resolve();
	await expect(starting).rejects.toThrow();
	expect(launch).not.toHaveBeenCalled();
	await expect(writer.write(ctx, scope, { ...basis, operationId: randomUUID(), kind: "start" })).rejects.toThrow();
});

async function recordLaunch(id: string, operationId: string) {
	await writeBacklogTaskStartReadinessOperation({
		schemaVersion: 1,
		workspaceId: task.workspaceId,
		workspacePath: root,
		taskId: id,
		taskIncarnationCreatedAtEpochMs: task.taskCreatedAt,
		acceptedAtEpochMs: 6,
		startRequested: true,
		acceptedStartRequest: { taskId: id },
		acceptedRequestOriginEvidence: {
			...evidence,
			verifiedChairOperation: id === task.taskId ? operationId : undefined,
		},
		review: { operationId: randomUUID(), phase: "ready", summary: "待启动", updatedAtEpochMs: 6 },
		reports: [],
		completedReadOnlyRoundCount: 0,
		readOnlyEvidence: [],
		lastDependencyFingerprint: null,
		sameDependencyAttemptCount: 0,
		nextAttemptAtEpochMs: 0,
		agentProcessLaunchMayHaveBegunAtEpochMs: null,
		previousWorkspaceIds: [],
		launchingSessionSnapshot: null,
		initialPromptSha256: null,
		appliedRevisionTaskFingerprint: null,
		failureHistory: [],
		conditionOverrides: [],
	});
}
it("启动恢复跳过受管意图，普通卡仍可恢复", async () => {
	const operationId = randomUUID();
	const entered = deferred<void>();
	for (const id of [task.taskId, "ordinary"]) await recordLaunch(id, operationId);
	const restored = await readBacklogTaskStartReadinessOperation(task.workspaceId, task.taskId, task.taskCreatedAt);
	expect(restored?.acceptedRequestOriginEvidence.verifiedChairOperation).toBe(operationId);
	const scope = vi.fn(async () => ({ workspaceId: task.workspaceId, workspacePath: root }));
	const recovery = createBacklogTaskStartReadinessRecovery({
		resolveScope: scope,
		resume: async () => {
			entered.resolve();
		},
		warn: vi.fn(),
	});
	try {
		recovery.start();
		await entered.promise;
	} finally {
		await recovery.close();
	}
	expect(scope).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "ordinary" }));
});

it("已受理和失败不冒充送达，意图不明冻结，确未写入才算取消", () => {
	const row = { digest: "sample" };
	const record = createPendingTaskMessageInjectionRecord({
		source: "chief_of_staff",
		taskId: task.taskId,
		idempotencyKey: "example",
		promptSha256: row.digest,
		nowIso: new Date().toISOString(),
		agentIdleGate: { waitDeadlineAtIso: new Date().toISOString(), queueEntryId: "queue" },
	});
	expect(deliveryStatus(row, record)).toBe("queued");
	expect(deliveryStatus(row, { ...record, agent_idle_gate_passed_at: new Date().toISOString() })).toBe("queued");
	expect(deliveryStatus(row, { ...record, terminal_delivery_status: "delivered_and_submit_confirmed" })).toBe(
		"unknown",
	);
	expect(
		deliveryStatus(row, {
			...record,
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "codex_native_prompt_delivery_unconfirmed",
		}),
	).toBe("unknown");
	expect(
		deliveryStatus(row, {
			...record,
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "cancelled_before_delivery",
		}),
	).toBe("cancelled");
});

it("解管先归还卡，确未发的按原键取消，未知消息按原号补证后再放开", async () => {
	const { admin, trial, proof, input, api } = await fixture();
	await trial.attach(proof, input);
	const { taskId, workspaceId } = task;
	const db = openDatabase(
		join(root, ".cline", "kanban", "chair", sha256Hex(admin.instanceId), sha256Hex(workspaceId), "operations.sqlite"),
	);
	const pending = "校对前两行。";
	const missing = "校对尾页。";
	const id = randomUUID();
	const unknownId = randomUUID();
	const queueEntryId = randomUUID();
	const ledgerPath = getTaskMessageInjectionLedgerPath(join(root, "state"));
	const nowIso = new Date().toISOString();
	try {
		trial.deliveries.reserve(db, id, proof.grant, pending);
		trial.deliveries.reserve(db, unknownId, proof.grant, missing);
	} finally {
		db.close();
	}
	await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
		records: [
			createPendingTaskMessageInjectionRecord({
				source: "chief_of_staff",
				taskId,
				idempotencyKey: id,
				promptSha256: sha256Hex(pending),
				nowIso,
				agentIdleGate: { waitDeadlineAtIso: new Date(Date.now() + 60000).toISOString(), queueEntryId },
			}),
			createPendingTaskMessageInjectionRecord({
				source: "chief_of_staff",
				taskId,
				idempotencyKey: unknownId,
				promptSha256: sha256Hex(missing),
				nowIso,
			}),
		],
		result: null,
	}));
	await enqueueAgentIdleGatedProgrammaticInjectionIntoQueue({
		workspaceId,
		enqueue: {
			taskId,
			queueEntryId,
			text: pending,
			injectionLedgerIdempotencyKey: id,
			injectionSource: "chief_of_staff",
			agentIdleWaitDeadlineAtEpochMs: Date.now() + 60000,
		},
	});
	expect((await trial.readDeliveries()).map((r) => r.status)).toEqual(["queued", "unknown"]);
	await trial.finish();
	expect(await api.isManaged(workspaceId, taskId)).toBe(false);
	expect((await trial.readDeliveries()).map((r) => r.status)).toEqual(["cancelled", "unknown"]);
	await trial.assertMessage(workspaceId, taskId, pending);
	await expect(trial.assertMessage(workspaceId, taskId, missing)).rejects.toThrow("原回执");
	await recordTaskMessageTerminalDeliveryOutcome({
		ledgerPath,
		taskId,
		idempotencyKey: unknownId,
		nowIso,
		status: "delivered_and_submit_confirmed",
		codexNativePromptDeliveryEvidence: {
			clientUserMessageId: randomUUID(),
			nativeSessionId: "thread",
			nativeTurnId: "turn",
			nativeUserMessageId: "accepted",
		},
	});
	await trial.assertMessage(workspaceId, taskId, missing);
	expect((await trial.readDeliveries()).map((r) => r.status)).toEqual(["cancelled", "delivered"]);
});

it("重签只能沿用原委托，跨进程重读不自动取得主持权", async () => {
	const { trial, api, proof, input, admin } = await fixture();
	await trial.attach(proof, input);
	const ready = vi.fn<(admin: ChairAdministration) => void>();
	const options = {
		task: { ...task, instanceId: admin.instanceId },
		creator: { ...creator, instanceId: admin.instanceId },
		isCurrent: (id: string) => id === ready.mock.calls[0][0].current(),
		hostingReady: () => true,
		serialize: <T>(run: () => Promise<T>) => run(),
		live: () => null,
	};
	for (const key of ["task", "creator"] as const) {
		const foreign = { ...options, [key]: { ...options[key], instanceId: "foreign" } };
		await expect(
			installChair({ workspaceId: task.workspaceId, ready, trial: foreign }, async () => {}),
		).rejects.toThrow();
	}
	expect(ready).not.toHaveBeenCalled();
	const next = await installChair({ workspaceId: task.workspaceId, ready, trial: options }, async () => {});
	if (!next.trial) throw Error("试用未恢复");
	expect(() => next.authorized(proof)).toThrow();
	expect(await next.isManaged(task.workspaceId, task.taskId)).toBe(true);
	admin.revoke(proof.grant);
	expect(() => api.authorized(proof)).toThrow();
	const save = vi.fn<(credential: Credential) => void>();
	ready.mock.calls[0][0].replace("renewed", null, save);
	const fresh = save.mock.calls[0][0];
	await expect(next.trial.attach(fresh, { ...input, delegationId: randomUUID() })).rejects.toThrow();
	await expect(next.trial.attach(fresh, input)).resolves.toEqual({ started: false });
	expect(() => next.authorized(proof)).toThrow();
	expect(() => next.authorized(fresh)).not.toThrow();
	await next.trial.suspend();
	expect(() => next.authorized(fresh)).toThrow();
	expect(await next.isManaged(task.workspaceId, task.taskId)).toBe(true);
	await next.trial.finish();
	expect(await next.isManaged(task.workspaceId, task.taskId)).toBe(false);
});

function openTrialDatabase(instanceId: string) {
	return openDatabase(
		join(root, ".cline", "kanban", "chair", sha256Hex(instanceId), sha256Hex(task.workspaceId), "operations.sqlite"),
	);
}

it("仅原试用请求确证尚未拉起时允许重签重新首启，不凭未知或其他请求恢复", async () => {
	const { admin, api, trial, proof, input, renew } = await fixture();
	await trial.attach(proof, input);
	const id = randomUUID();
	const db = openTrialDatabase(admin.instanceId);
	try {
		trial.reserveStart(db, id, card.prompt);
		db.prepare("UPDATE delegations SET started=-1 WHERE id=?").run(input.delegationId);
	} finally {
		db.close();
	}
	await trial.suspend();
	await expect(trial.preview()).rejects.toThrow("首启情况");
	await recordLaunch(task.taskId, randomUUID());
	await expect(trial.preview()).rejects.toThrow("首启情况");
	await recordLaunch(task.taskId, id);
	const record = await readBacklogTaskStartReadinessOperation(task.workspaceId, task.taskId, task.taskCreatedAt);
	if (!record) throw Error("没有原首启记录");
	await writeBacklogTaskStartReadinessOperation({ ...record, agentProcessLaunchMayHaveBegunAtEpochMs: Date.now() });
	await expect(trial.preview()).rejects.toThrow("首启情况");
	await writeBacklogTaskStartReadinessOperation({ ...record, review: { ...record.review, phase: "start_failed" } });
	source.state.mockResolvedValue({ board: { columns: [{ id: "in_progress", cards: [card] }] }, sessions: {} });
	await expect(trial.preview()).resolves.toMatchObject({ started: false, retryStart: true });
	const fresh = renew();
	await trial.attach(fresh, input);
	expect(trial.attached()).toBe(true);
	expect(() => trial.assertStart(task.workspaceId, task.taskId, id, card)).toThrow();
	trial.release();
	expect(trial.attached()).toBe(false);
	expect(await api.isManaged(task.workspaceId, task.taskId)).toBe(false);
});

it("未入队和丢回执分开，只有前者解除同文禁重发", async () => {
	const { admin, trial, proof, input } = await fixture();
	await trial.attach(proof, input);
	const rejected = randomUUID(),
		missing = randomUUID();
	const db = openTrialDatabase(admin.instanceId);
	try {
		trial.deliveries.reserve(db, rejected, proof.grant, "第一条");
		trial.deliveries.reserve(db, missing, proof.grant, "第二条");
		db.prepare("DELETE FROM prelaunch").run();
	} finally {
		db.close();
	}
	await trial.deliveries.rejected(rejected);
	trial.release();
	expect(trial.attached()).toBe(false);
	expect((await trial.readDeliveries()).map((d) => d.status)).toEqual(["cancelled", "unknown"]);
	await trial.assertMessage(task.workspaceId, task.taskId, "第一条");
	await expect(trial.assertMessage(task.workspaceId, task.taskId, "第二条")).rejects.toThrow("原回执");
});

async function pendingRevision() {
	const enqueue = vi.fn<Parameters<typeof installChair>[1]>().mockResolvedValue(undefined);
	const { admin, trial, proof, input, renew } = await fixture(enqueue);
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await previewStorage(root, admin.instanceId);
	const read = async () => loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	const original = (await read()).decisions[0];
	input.reference = original.versions[0].reference;
	input.initialReceived.mockResolvedValue(false);
	await trial.attach(proof, input);
	const db = openTrialDatabase(admin.instanceId);
	try {
		db.prepare("UPDATE delegations SET started=1 WHERE id=?").run(input.delegationId);
	} finally {
		db.close();
	}
	const launched = { columns: [{ id: "in_progress", cards: [card] }] };
	source.board.mockResolvedValue(launched);
	source.state.mockResolvedValue({ board: launched, sessions: {} });
	await declareTaskDecisionDependencies(storage, read, task, [input.reference]);
	const connect = (credential: Credential) => {
		const authority = admin.local(credential, { ownerAvailable: async () => true, verifyReporter: async () => null });
		authority.host.listWorkspaces = async () => [{ workspaceId: task.workspaceId, repoPath: root }];
		authority.host.listSessions = async () => [];
		return new LocalControl(storage, authority, 2000, root);
	};
	const control = connect(proof);
	await control.bind(input.delegationId, task, input.reference);
	const id = randomUUID();
	const text = "只核对封面的日期。";
	await board.record({
		text,
		inputId: id,
		browserSessionId: "demo",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	await control.reserve(id, text, input.reference, Date.now());
	const apply = () => control.apply(id, text, { kind: "revise", quote: text }, admin.instanceId);
	input.initialReceived.mockRejectedValueOnce(new Error("回执未读到"));
	expect(await apply()).toBe(`${original.decisionId}@2`);
	expect((await read()).decisions[0].currentVersion).toBe(2);
	await control.onInitialReceipt();
	expect(enqueue).not.toHaveBeenCalled();
	expect((await control.read()).inputs[0].awaitingInitialFor).toBe(input.delegationId);
	const pending = findPendingDecisionChanges(await read(), (await loadTaskDecisionDependencies(storage)).dependencies);
	const notification = buildMissingNotifications(pending, [], new Date())[0];
	const key = `user-intent-${notification.notificationId}-1`;
	const reconnect = async () => {
		await trial.suspend();
		const fresh = renew();
		input.initialReceived.mockResolvedValue(true);
		await trial.attach(fresh, input);
		return connect(fresh);
	};
	return {
		id,
		apply,
		text,
		control,
		reconnect,
		notification,
		key,
		enqueue,
		storage,
		proof,
		trial,
		admin,
		input,
		board,
	};
}

it("首发前改口先保存，重签并核实首发后只补第一次通知，巡查失败后可接续", async () => {
	const { id, control, reconnect, notification, key, text, enqueue, storage, admin } = await pendingRevision();
	const renewed = await reconnect();
	const patrol = vi.spyOn(renewed, "patrol").mockRejectedValueOnce(new Error("锁忙"));
	await renewed.onInitialReceipt();
	expect(enqueue).not.toHaveBeenCalled();
	expect((await renewed.read()).inputs[0].awaitingInitialFor).toBeDefined();
	await Promise.all([renewed.onInitialReceipt(), renewed.onInitialReceipt()]);
	expect(patrol).toHaveBeenLastCalledWith(id, {
		task: { ...task, instanceId: admin.instanceId },
		notificationId: notification.notificationId,
	});
	expect(enqueue).toHaveBeenCalledExactlyOnceWith(task, expect.stringContaining(text), key);
	expect((await loadRevisionNotifications(storage))[0].sendAttempts[0].idempotencyKey).toBe(key);
	expect((await renewed.read()).inputs[0].awaitingInitialFor).toBeUndefined();
	await renewed.onInitialReceipt();
	await control.onInitialReceipt();
	expect(enqueue).toHaveBeenCalledTimes(1);
});

it("同任确认只巡查一次，重复输入不触发第二次派送", async () => {
	const { apply, control, input, enqueue } = await pendingRevision();
	input.initialReceived.mockResolvedValue(true);
	await control.onInitialReceipt();
	await apply();
	expect(enqueue).toHaveBeenCalledTimes(1);
});

it.each(["suspend", "unavailable"])("写入投递意图前 %s，重签后仍能按原号首次通知", async (failure) => {
	const { control, reconnect, input, trial, enqueue, storage, key, text } = await pendingRevision();
	// 首次读取允许进入巡查。模拟所属端在真正写入投递意图前停写或核验失败。
	input.initialReceived.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
		if (failure === "suspend") await trial.suspend();
		else throw Error("首条回执暂时不可读");
		return true;
	});
	await control.onInitialReceipt();
	expect((await loadRevisionNotifications(storage))[0].sendAttempts).toEqual([]);
	expect((await control.read()).inputs[0].awaitingInitialFor).toBe(input.delegationId);
	expect(await trial.readDeliveries()).toEqual([]);
	expect(enqueue).not.toHaveBeenCalled();
	const renewed = await reconnect();
	await renewed.onInitialReceipt();
	await renewed.onInitialReceipt();
	expect(enqueue).toHaveBeenCalledExactlyOnceWith(task, expect.stringContaining(text), key);
});

it("已写入投递意图但入队结果未知，重签后只核对旧号", async () => {
	const { control, reconnect, input, trial, enqueue, storage, key } = await pendingRevision();
	input.initialReceived.mockResolvedValue(true);
	enqueue.mockRejectedValueOnce(Error("入队回执丢失"));
	await control.onInitialReceipt();
	expect((await loadRevisionNotifications(storage))[0].sendAttempts).toEqual([]);
	expect(await trial.readDeliveries()).toMatchObject([{ deliveryId: key, status: "unknown" }]);
	const renewed = await reconnect();
	await renewed.onInitialReceipt();
	await renewed.onInitialReceipt();
	expect((await renewed.read()).inputs[0].awaitingInitialFor).toBeUndefined();
	expect(await trial.readDeliveries()).toMatchObject([{ deliveryId: key, status: "unknown" }]);
	expect(enqueue).toHaveBeenCalledTimes(1);
});

it("读取首发回执时再次改口，不等下轮定时观察就处理最新版本", async () => {
	const { control, input, board, admin, enqueue, notification } = await pendingRevision();
	const entered = deferred<void>();
	const release = deferred<boolean>();
	input.initialReceived.mockResolvedValue(true).mockImplementationOnce(() => {
		entered.resolve();
		return release.promise;
	});
	const observing = control.onInitialReceipt();
	await entered.promise;
	const id = randomUUID();
	const text = "改为只核对书脊日期。";
	await board.record({
		text,
		inputId: id,
		browserSessionId: "demo",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	await control.reserve(id, text, notification.changedTo, Date.now());
	const joined = deferred<void>();
	const check = control.onInitialReceipt.bind(control);
	vi.spyOn(control, "onInitialReceipt").mockImplementationOnce((fresh) => {
		joined.resolve();
		return check(fresh);
	});
	const applied = control.apply(id, text, { kind: "revise", quote: text }, admin.instanceId);
	try {
		await Promise.race([joined.promise, applied]);
	} finally {
		release.resolve(true);
	}
	await Promise.all([observing, applied]);
	expect(enqueue).toHaveBeenCalledTimes(1);
	expect(enqueue.mock.calls[0][1]).toContain(text);
	expect(enqueue.mock.calls[0][1]).toContain(`${notification.decisionId}@3`);
});

it.each(["cancelled", "unknown", "attempt", "queue", "ledger", "old", "foreign"])(
	"重签时不因等待标记重发 %s",
	async (kind) => {
		const { control, reconnect, key, notification, enqueue, storage, proof, trial, admin } = await pendingRevision();
		const nowIso = new Date().toISOString();
		if (kind === "cancelled" || kind === "unknown") {
			const db = openTrialDatabase(admin.instanceId);
			try {
				trial.deliveries.reserve(db, key, proof.grant, "旧通知");
			} finally {
				db.close();
			}
			if (kind === "cancelled") await trial.deliveries.rejected(key);
		} else if (kind === "attempt") {
			await appendRevisionNotificationRecords(storage, [
				notification,
				{
					v: 1,
					recordType: "notification_send_attempted",
					notificationId: notification.notificationId,
					idempotencyKey: key,
					attemptedAt: nowIso,
					accepted: false,
					detail: "未接受",
				},
			]);
		} else if (kind === "queue") {
			await enqueueAgentIdleGatedProgrammaticInjectionIntoQueue({
				workspaceId: task.workspaceId,
				enqueue: {
					taskId: task.taskId,
					queueEntryId: randomUUID(),
					text: "旧通知",
					injectionLedgerIdempotencyKey: key,
					injectionSource: "chief_of_staff",
					agentIdleWaitDeadlineAtEpochMs: Date.now() + 60000,
				},
			});
		} else if (kind === "ledger") {
			await withTaskMessageInjectionLedgerLock(getTaskMessageInjectionLedgerPath(join(root, "state")), async () => ({
				records: [
					createPendingTaskMessageInjectionRecord({
						source: "chief_of_staff",
						taskId: task.taskId,
						idempotencyKey: key,
						promptSha256: sha256Hex("旧通知"),
						nowIso,
					}),
				],
				result: null,
			}));
		} else {
			const saved = await control.read();
			if (kind === "old") saved.v = 1;
			else saved.inputs[0].awaitingInitialFor = randomUUID();
			await writeJsonFileAtomic(join(root, "local-delegations.json"), saved);
		}
		const renewed = await reconnect();
		await renewed.onInitialReceipt();
		await renewed.onInitialReceipt();
		expect(enqueue).not.toHaveBeenCalled();
	},
);

it("已取消的改口只在明确重派时用新号重建，旧号、未知和已答复都不能再发", async () => {
	const enqueue = vi
		.fn<Parameters<typeof installChair>[1]>()
		.mockResolvedValueOnce(false)
		.mockResolvedValue(undefined);
	const { admin, api, trial, proof, input, renew } = await fixture(enqueue);
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await previewStorage(root, admin.instanceId);
	const read = async () => loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	const original = (await read()).decisions[0];
	input.reference = original.versions[0].reference;
	await trial.attach(proof, input);
	const db = openTrialDatabase(admin.instanceId);
	try {
		db.prepare("UPDATE delegations SET started=1 WHERE id=?").run(input.delegationId);
	} finally {
		db.close();
	}
	const launched = {
		columns: [{ id: "in_progress", cards: [{ ...card, mostRecentlyLaunchedAgentSessionAgentId: "codex" }] }],
	};
	source.state.mockResolvedValue({ board: launched, sessions: {} });
	source.board.mockResolvedValue(launched);
	await declareTaskDecisionDependencies(storage, read, task, [input.reference]);
	const text = "检查封面和日期。";
	await board.record({
		text,
		inputId: randomUUID(),
		browserSessionId: "demo",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	const { utterances } = await loadUtteranceIndex(storage);
	const origin = utterances.find((u) => u.text === text);
	if (!origin) throw Error("合成改口缺失");
	const ref = formatDecisionReference(
		await reviseDecision(storage, utterances, {
			decisionId: original.decisionId,
			change: { operationId: randomUUID(), sourceId: origin.utteranceId, expected: input.reference },
			quotes: [{ source: "utterance_index", utteranceId: origin.utteranceId, quoteText: text }],
			content: text,
			recordedBy: null,
			strength: "stated_on_its_own",
			reason: "user_changed_decision",
		}),
	);
	const ledger = await read();
	const notification = buildMissingNotifications(
		findPendingDecisionChanges(ledger, (await loadTaskDecisionDependencies(storage)).dependencies),
		[],
		new Date(),
	)[0];
	await appendRevisionNotificationRecords(storage, [notification]);
	const latest = ledger.decisions[0].versions.at(-1);
	if (!latest) throw Error("未读到改口");
	const body = formatRevisionNotificationMessage(notification, `${text}\n（这一版的状态：${latest.status}）`);
	const id = `user-intent-${notification.notificationId}-1`;
	const dispatch = (credential: Credential) =>
		admin
			.local(credential, { ownerAvailable: async () => true, verifyReporter: async () => null })
			.host.sendProgramMessage({
				workspace: { workspaceId: task.workspaceId, repoPath: root },
				taskId: task.taskId,
				text: body,
				idempotencyKey: id,
			});
	input.initialReceived.mockResolvedValueOnce(false);
	await dispatch(proof);
	expect(enqueue).not.toHaveBeenCalled();
	await dispatch(proof);
	expect(enqueue).toHaveBeenCalledTimes(1);
	expect(await trial.readDeliveries()).toMatchObject([
		{ status: "cancelled", summary: expect.stringContaining(text) },
	]);
	await trial.suspend();
	const fresh = renew();
	await trial.attach(fresh, input);
	const writer = api.authorized(fresh);
	await dispatch(fresh);
	expect(enqueue).toHaveBeenCalledTimes(1);
	await expect(writer.retryRevision(input.delegationId, input.reference, randomUUID())).rejects.toThrow();
	const request = randomUUID();
	await writer.retryRevision(input.delegationId, ref, request);
	const newId = enqueue.mock.calls[1][2];
	expect(newId).not.toBe(id);
	expect(enqueue.mock.calls[1][1]).toBe(body);
	expect((await loadRevisionNotifications(storage))[0].sendAttempts.at(-1)?.idempotencyKey).toBe(newId);
	const canSend = await api.checkDelivery(task.workspaceId, task.taskId, newId, body);
	expect(canSend?.trial).toBe(true);
	expect(await api.checkDelivery(task.workspaceId, task.taskId, id, body)).toBeNull();
	await expect(writer.retryRevision(input.delegationId, ref, request)).rejects.toThrow();
	await expect(writer.retryRevision(input.delegationId, ref, randomUUID())).rejects.toThrow();
	await answerDecisionChange(storage, read, {
		task,
		decisionId: original.decisionId,
		answering: { kind: "version", reference: ref },
		answer: "adapted",
		explanation: "已更新范围。",
	});
	expect(await api.checkDelivery(task.workspaceId, task.taskId, newId, body)).toBeNull();
	await expect(writer.retryRevision(input.delegationId, ref, randomUUID())).rejects.toThrow();
	expect(enqueue).toHaveBeenCalledTimes(2);
});
