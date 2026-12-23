import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	readBacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { createBacklogTaskStartReadinessRecovery } from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-recovery";
import { type Credential, openDatabase } from "../../../src/chair/grant";
import { type ChairAdministration, installChair } from "../../../src/chair/owner";
import { CHAIR_SCHEMA_VERSION } from "../../../src/chair/protocol";
import { trialSettings } from "../../../src/chair/trial-owner";
import { deliveryStatus } from "../../../src/chair/trial-owner-deliveries";
import { previewStorage } from "../../../src/chief-of-staff/board-port";
import { runtimeBoardCardSchema } from "../../../src/core/api-contract";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import { enqueueAgentIdleGatedProgrammaticInjectionIntoQueue } from "../../../src/state/enqueue-agent-idle-gated-programmatic-injection-into-prompt-delivery-queue";
import {
	formatDecisionReference,
	loadDecisionLedger,
	reviseDecision,
} from "../../../src/user-intent-records/decision-ledger";
import { createRecordsStorage } from "../../../src/user-intent-records/records-storage";
import {
	appendRevisionNotificationRecords,
	buildMissingNotifications,
	formatRevisionNotificationMessage,
	loadRevisionNotifications,
} from "../../../src/user-intent-records/revision-notifications";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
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
const task = { workspaceId: "studio", taskId: "proof", taskCreatedAt: 5 };
const creator = { workspaceId: "studio", taskId: "editor", taskCreatedAt: 1 };
const card = runtimeBoardCardSchema.parse({
	id: task.taskId,
	agentId: "codex",
	title: "试印",
	prompt: "校对目录。",
	baseRef: "main",
	startInPlanMode: false,
	createdAt: 5,
	updatedAt: 5,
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
	const options = {
		task,
		creator,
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
	const input = { delegationId: randomUUID(), fingerprint: trialSettings(card), reference: "D-abcd@1" };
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

it.each(["suspend-first", "finish-first"])("首启等待期间 %s，随时解管，旧任不得再次拉起", async (order) => {
	const { trial, proof, input, api, admin, stop } = await fixture();
	const storage = createRecordsStorage(join(root, "intent"));
	await previewStorage(root);
	const ledger = await loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	input.reference = ledger.decisions[0].versions[0].reference;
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
				trial.assertStart(task.workspaceId, task.taskId, op, card);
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
		taskIncarnationCreatedAtEpochMs: 5,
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
	const restored = await readBacklogTaskStartReadinessOperation(task.workspaceId, task.taskId, 5);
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
		task,
		creator,
		isCurrent: (id: string) => id === ready.mock.calls[0][0].current(),
		hostingReady: () => true,
		serialize: <T>(run: () => Promise<T>) => run(),
		live: () => null,
	};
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
		trial.reserveStart(db, id);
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

it("已取消的改口只在明确重派时用新号重建，旧号、未知和已答复都不能再发", async () => {
	const enqueue = vi
		.fn<Parameters<typeof installChair>[1]>()
		.mockResolvedValueOnce(false)
		.mockResolvedValue(undefined);
	const { admin, api, trial, proof, input, renew } = await fixture(enqueue);
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await previewStorage(root);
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
