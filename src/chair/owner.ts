import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { CockpitWriteGrant } from "../cockpit/registry";
import type { RuntimeBoardCard } from "../core/api-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	resolveTaskMessageNativeAcceptance,
} from "../core/task-message-injection-ledger";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus,
} from "../state/queued-task-prompt-delivery-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { getWorkspaceDirectoryPath, loadWorkspaceBoardById } from "../state/workspace-state";
import type { AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies } from "../trpc/agent-idle-gated-programmatic-task-chat-message-enqueue";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import {
	answerCurrentDecision,
	answerDecisionReferenceStanding,
	loadDecisionLedger,
	parseDecisionReference,
} from "../user-intent-records/decision-ledger";
import { createKanbanHostAccess } from "../user-intent-records/kanban-host-access";
import { containsQuotaPercentage, talksAboutQuotaRemainingStatus } from "../user-intent-records/quota-status-talk";
import {
	appendRecordLines,
	createRecordsStorage,
	ensureRecordsRoot,
	readRecordLines,
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
	writeEmptyMarkerFile,
} from "../user-intent-records/records-storage";
import {
	appendRevisionNotificationRecords,
	buildMissingNotifications,
	formatRevisionNotificationMessage,
	notificationRecordSchema,
} from "../user-intent-records/revision-notifications";
import type { DependentTask } from "../user-intent-records/task-decision-dependencies";
import {
	declareTaskDecisionDependencies,
	findPendingDecisionChanges,
	loadTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex, sha256Hex } from "../user-intent-records/utterance-index";
import { type Credential, credential, openDatabase, privateDirectory, RoleAuthority } from "./grant";
import type { LocalAuthority } from "./local";

import { type ChairReceipt, type ChairRequest, receipt } from "./protocol";
import { type TrialInstallation, TrialOwner, trialSettings } from "./trial-owner";
import { localTrialSources, trialDependency } from "./trial-start";
export type { TrialOwner, TrialInstallation };
type WriteContext = Pick<RuntimeTrpcContext, "kanbanRequestOriginActorEvidence"> & {
	taskCardActionApi: Pick<
		RuntimeTrpcContext["taskCardActionApi"],
		"startTaskCardAgentSessionMovingItIntoInProgress" | "updateTaskCardFieldValues"
	>;
	runtimeApi: Pick<RuntimeTrpcContext["runtimeApi"], "enqueueAgentIdleGatedProgrammaticTaskChatMessage">;
	workspaceApi?: RuntimeTrpcContext["workspaceApi"];
};
export const chairHeader = "x-kanban-chair-grant";
const allowedPaths = new Set([
	"/api/trpc/chair.write",
	"/api/trpc/cockpit.putConflict",
	"/api/trpc/cockpit.registerMaterial",
]);
const key = z.string().trim().min(1).max(128);
export interface ChairAdministration {
	readonly instanceId: string;
	current(): string | null;
	local(
		proof: Credential,
		checks: Pick<LocalAuthority, "verifyReporter" | "ownerAvailable" | "readBack" | "readMonitoring">,
	): LocalAuthority;
	replace(host: string, previous: string | null, save: (grant: Credential) => void): void;
	revoke(grantId: string): void;
}
export interface ChairInstallation {
	workspaceId: string;
	trial?: TrialInstallation;
	additionalWorkspaceIds?: readonly string[];
	// 仅供受信的所属端组合根持有。无网络签发或自助接管入口。
	ready: (admin: ChairAdministration) => void;
}
function deny(): never {
	throw new TRPCError({ code: "FORBIDDEN", message: "主持凭证、身份或操作范围不符。" });
}
function conflict(): never {
	throw new TRPCError({ code: "CONFLICT", message: "委托、依据或操作记录需要重新核对。" });
}
function assertPrompt(text: string) {
	if (
		!scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed ||
		!scanOutboundWorkingAgentPromptForQuotaLeakage(text.replace(/\s+/gu, " ")).allowed ||
		containsQuotaPercentage(text) ||
		containsQuotaPercentage(text.replace(/\s+/gu, " ")) ||
		talksAboutQuotaRemainingStatus(text.replace(/\s+/gu, " ")) ||
		talksAboutQuotaRemainingStatus(text)
	)
		deny();
}

export function allowChairTransport(req: IncomingMessage) {
	if (req.headers[chairHeader] === undefined) return true;
	return (
		req.method === "POST" &&
		allowedPaths.has(req.url ?? "") &&
		typeof req.headers[chairHeader] === "string" &&
		!String(req.headers["x-kanban-workspace-id"] ?? "").includes("~")
	);
}
function readProof(header: unknown) {
	if (typeof header !== "string" || !/^[a-zA-Z0-9_-]{1,4096}$/u.test(header)) deny();
	try {
		return credential.parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
	} catch {
		return deny();
	}
}
function settings(card: RuntimeBoardCard) {
	return sha256Hex(
		JSON.stringify([
			card.id,
			card.createdAt,
			card.agentId,
			card.prompt,
			card.title,
			card.baseRef,
			card.worktreeMode,
			card.startInPlanMode,
			card.taskAgentPermissionMode,
			card.terminalAgentModelOverrideSettings,
			card.taskAgentSessionInitialization,
			card.parentSessionId,
		]),
	);
}

export async function installChair(
	configuration: ChairInstallation,
	enqueueRevision: (task: DependentTask, text: string, key: string) => Promise<void> | Promise<false | undefined>,
	queue?: Pick<AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies, "notifyQueueMutated">,
) {
	const identity = await readOrCreatePersistentKanbanInstanceIdentity();
	const instanceId = identity.persistentKanbanInstanceId;
	const workspaces = new Set(
		[configuration.workspaceId, ...(configuration.additionalWorkspaceIds ?? [])].map((w) => key.parse(w)),
	);
	if (
		configuration.trial &&
		(configuration.trial.task.instanceId !== instanceId ||
			configuration.trial.creator.instanceId !== instanceId ||
			configuration.trial.task.workspaceId !== configuration.workspaceId ||
			workspaces.size !== 1)
	)
		deny();
	const root = privateDirectory(join(getRuntimeHomePath(), "chair", sha256Hex(instanceId)));
	const admin = Symbol();
	const authority = new RoleAuthority(root, instanceId, admin);
	const store = createRecordsStorage(resolveUserIntentRecordsRootDirectory());
	const journalPath = (workspace: string) =>
		join(privateDirectory(join(root, sha256Hex(workspace))), "operations.sqlite");
	for (const workspace of workspaces) {
		const journal = journalPath(workspace);
		const db = openDatabase(journal, true);
		try {
			db.exec(
				"CREATE TABLE IF NOT EXISTS prelaunch(delegation TEXT PRIMARY KEY, reference TEXT NOT NULL, operation TEXT, desired TEXT); CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, digest TEXT NOT NULL, response TEXT); CREATE TABLE IF NOT EXISTS delegations(id TEXT PRIMARY KEY, task TEXT UNIQUE, created INTEGER, settings TEXT, started INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS outgoing(id TEXT PRIMARY KEY, delegation TEXT NOT NULL, grant_id TEXT NOT NULL, digest TEXT NOT NULL, basis TEXT NOT NULL)",
			);
		} finally {
			db.close();
		}
	}
	const trial = configuration.trial
		? new TrialOwner(
				configuration.trial,
				journalPath(configuration.workspaceId),
				authority,
				() => authority.current(admin),
				assertPrompt,
				queue,
			)
		: undefined;
	const checkTrial = (proof: Credential) => {
		if (configuration.trial && !configuration.trial.isCurrent(proof.grant)) deny();
	};
	configuration.ready({
		instanceId,
		current: () => authority.current(admin),
		replace(host, previous, save) {
			authority.replace(admin, key.parse(host), randomUUID(), previous, save, true);
		},
		revoke: (id) => authority.revoke(admin, id),
		local(proof, checks) {
			authority.confirm(proof);
			checkTrial(proof);
			const available = async () => {
				authority.confirm(proof);
				checkTrial(proof);
				return checks.ownerAvailable();
			};
			const verifyTask = async (id: string, t: DependentTask) => {
				if (trial && (!trial.matches(t) || !trial.isCurrent(proof.grant))) return false;
				if (!workspaces.has(t.workspaceId) || !(await available())) return false;
				const board = await loadWorkspaceBoardById(t.workspaceId, {
					requireCompleteRead: true,
					requireExistingBoard: true,
				});
				const actual = board.columns.find(
					(c) =>
						c.id !== "backlog" &&
						c.id !== "trash" &&
						c.cards.some(
							(card) =>
								card.id === t.taskId &&
								card.createdAt === t.taskCreatedAt &&
								!card.taskShelvingState?.isShelved &&
								card.agentId === "codex" &&
								(!trial || !card.taskPeerInstanceOwnershipTransfer) &&
								!isTaskCardMovedOutToPeerInstance(card),
						),
				);
				if (!actual) return false;
				const db = openDatabase(journalPath(t.workspaceId));
				try {
					return !!db
						.prepare("SELECT 1 FROM delegations WHERE id=? AND task=? AND created=? AND started=1")
						.get(id, t.taskId, t.taskCreatedAt);
				} finally {
					db.close();
				}
			};
			const host = createKanbanHostAccess({
				queryTaskCreatorCategory: async () => null,
				describeNativeAcceptance: (record) => {
					const accepted = resolveTaskMessageNativeAcceptance(record);
					return accepted ? `${accepted.channel}#${accepted.native_event_id}` : null;
				},
				sendProgramMessage: async ({ workspace, taskId, text, idempotencyKey }) => {
					const { workspaceId } = workspace;
					if (!workspaces.has(workspaceId)) deny();
					// 改口由原话巡检产生，须允许通知依赖旧版的卡。不能借此发送任意主持消息。
					assertPrompt(text);
					const db = openDatabase(journalPath(workspaceId));
					try {
						const row = db.prepare("SELECT id,created FROM delegations WHERE task=?").get(taskId) as
							| { id: string; created: number }
							| undefined;
						if (!row) deny();
						const t = { workspaceId, taskId, taskCreatedAt: row.created };
						if (!(await verifyTask(row.id, t))) deny();
						if (trial) {
							await submitRevision(proof, row.id, t, { id: idempotencyKey, text });
						} else
							await authority.register(proof, async () => {
								await enqueueRevision(t, text, idempotencyKey);
							});
						return { outcome: "still_queued", detail: "已入队，等待执行卡接收" };
					} catch {
						return { outcome: "unknown", detail: "改口通知未确认，请查原账" };
					} finally {
						db.close();
					}
				},
			});
			return {
				instanceId,
				grantId: proof.grant,
				listener: randomUUID(),
				host,
				withGrant: async (action) => {
					checkTrial(proof);
					// 巡检从登记到发送均须处于有效任期，读事务允许同一任期并行投递。
					const release = authority.beginDelivery(admin, proof.grant);
					try {
						return await action();
					} finally {
						release();
					}
				},
				readMonitoring: checks.readMonitoring,
				initialReceived: trial ? () => trial.hasReceived(proof.grant) : undefined,
				revisionAttempted: trial ? revisionAttempted : undefined,
				verifyTask,
				ownerAvailable: available,
				verifyReporter: checks.verifyReporter,
				readBack: checks.readBack,
				reject(text) {
					try {
						assertPrompt(text);
						return false;
					} catch {
						return true;
					}
				},
			};
		},
	});
	const getLedger = async () => {
		const index = await loadUtteranceIndex(store);
		const ledger = await loadDecisionLedger(
			store,
			trial ? localTrialSources(index.utterances, instanceId) : index.utterances,
		);
		if (index.unreadableLineCount || ledger.skippedChangeRecordCount) conflict();
		return ledger;
	};
	const getExclusiveLedger = async (reference: string, beforeStart = true) => {
		const selected = parseDecisionReference(reference);
		const ledger = await getLedger();
		const standing = answerDecisionReferenceStanding(ledger, reference);
		const records = await loadTaskDecisionDependencies(store);
		if (!configuration.trial || !selected || standing.answer !== "仍是当前版本" || standing.status !== "有效")
			conflict();
		trialDependency({ instanceId, records }, configuration.trial.task, selected, beforeStart);
		const current = answerCurrentDecision(ledger, selected.decisionId)?.current;
		if (!current || current.quotes.some((q) => !q.verified || q.hidden)) conflict();
		return ledger;
	};
	const readBasis = async (workspace: string, taskId: string, created: number, allowEmpty = false) => {
		const ledger = await getLedger();
		const stored = await loadTaskDecisionDependencies(store);
		if (stored.skippedRecordCount) conflict();
		const references = stored.dependencies
			.filter(
				(d) => d.task.workspaceId === workspace && d.task.taskId === taskId && d.task.taskCreatedAt === created,
			)
			.map((d) => `${d.decisionId}@${d.version}`)
			.sort();
		if (
			(!references.length && !allowEmpty) ||
			references.some((ref) => answerDecisionReferenceStanding(ledger, ref).answer !== "仍是当前版本")
		)
			conflict();
		return references;
	};
	// 改口的收件人仍依赖旧版。每次派送都从当前未答变更重新生成正文，而非允许任意过期依据。
	async function revisionAttempted(notificationId: string) {
		if (!configuration.trial || !/^N-[a-f0-9]{10}$/u.test(notificationId)) conflict();
		const { workspaceId, taskId } = configuration.trial.task;
		const prefix = `user-intent-${notificationId}-`;
		// 无论取消、未知、已送还是只写了投递意图，都不能借启动回执自动重发。
		const history = await readRecordLines(recordsPaths.revisionNotifications(store.rootDirectory));
		if (history.unreadableLineCount) conflict();
		for (const raw of history.records) {
			const r = notificationRecordSchema.parse(raw);
			if (r.notificationId !== notificationId) continue;
			if (
				r.recordType === "notification_send_attempted" ||
				(r.recordType === "notification_observed" && r.state !== "not_sent_recipient_absent")
			)
				return true;
		}
		const ledger = await readTaskMessageInjectionLedger(
			getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId)),
		);
		if (ledger.some((r) => r.task_id === taskId && r.idempotency_key.startsWith(prefix))) return true;
		const queue = await readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(workspaceId);
		if (queue.filePresentButUnreadable) conflict();
		if (
			Object.values(queue.snapshot.entriesByTaskId)
				.flat()
				.some((e) => e.programmaticInjectionLedgerReceiptLink?.injectionLedgerIdempotencyKey.startsWith(prefix))
		)
			return true;
		const db = openDatabase(journalPath(workspaceId));
		try {
			return !!db
				.prepare(
					"SELECT 1 FROM trial_outgoing WHERE id LIKE ? UNION ALL SELECT 1 FROM outgoing WHERE id LIKE ? LIMIT 1",
				)
				.get(`${prefix}%`, `${prefix}%`);
		} finally {
			db.close();
		}
	}

	async function revision(
		t: DependentTask,
		query: { id: string; text: string } | { reference: string; requestId: string },
	) {
		const ledger = await getLedger();
		const stored = await loadTaskDecisionDependencies(store);
		if (stored.skippedRecordCount || !trial?.matches(t)) conflict();
		const changes = findPendingDecisionChanges(ledger, stored.dependencies).filter((c) => trial?.matches(c.task));
		const notification = buildMissingNotifications(changes, [], store.now()).find((n) =>
			"id" in query ? query.id.startsWith(`user-intent-${n.notificationId}-`) : n.changedTo === query.reference,
		);
		if (!notification) conflict();
		const decision = ledger.decisions.find((d) => d.decisionId === notification.decisionId);
		const current = decision?.versions[decision.currentVersion - 1];
		const text = formatRevisionNotificationMessage(
			notification,
			current ? `${current.content}\n（这一版的状态：${current.status}）` : null,
		);
		if ("id" in query && text !== query.text) conflict();
		assertPrompt(text);
		const id =
			"id" in query
				? query.id
				: `user-intent-${notification.notificationId}-trial-${z.string().uuid().parse(query.requestId)}`;
		const summary = notification.changedTo === "withdrawn" ? "撤回原要求" : `要求已改为 ${current?.content}`;
		return {
			id,
			text,
			notification,
			summary,
			basis: JSON.stringify([notification.dependedReference, notification.changedTo]),
		};
	}
	async function submitRevision(
		proof: Credential,
		delegation: string,
		t: DependentTask,
		query: { id: string; text: string } | { reference: string; requestId: string },
	) {
		if (!trial || !trial.matches(t) || !(await trial.hasReceived(proof.grant))) deny();
		const retry = "requestId" in query;
		if (retry) await getExclusiveLedger(query.reference, false);
		const { id, text, notification, summary, basis } = await revision(t, query);
		if (
			!retry &&
			(id !== `user-intent-${notification.notificationId}-1` ||
				(await revisionAttempted(notification.notificationId)))
		)
			deny();
		await trial.deliveries.assertNew(text);
		const previous = retry ? await trial.readDeliveries() : [];
		const db = openDatabase(journalPath(t.workspaceId));
		try {
			// 巡查已持有授权库的读事务。此处只写独立投递账，复核凭证并保持同样的
			// 读锁即可阻止吊销提交，不能在授权库中嵌套申请排他写锁。
			const release = authority.beginDelivery(admin, proof.grant);
			try {
				authority.confirm(proof);
				db.transaction(() => {
					if (!trial.isCurrent(proof.grant)) deny();
					const row = db
						.prepare(
							"SELECT reference FROM delegations d JOIN prelaunch p ON d.id=p.delegation WHERE d.id=? AND task=? AND created=? AND started=1",
						)
						.pluck()
						.get(delegation, t.taskId, t.taskCreatedAt);
					if (typeof row !== "string" || parseDecisionReference(row)?.decisionId !== notification.decisionId)
						deny();
					// 重签不重派。仅在新的明确请求下，按最新未答变更重建通知；不能夹带其他正文或越过未知回执。
					const prior = db
						.prepare("SELECT id FROM outgoing WHERE delegation=? AND basis=? AND id LIKE 'user-intent-%'")
						.pluck()
						.all(delegation, basis);
					if (
						retry
							? !prior.length ||
								!prior.every((k) => previous.some((p) => p.deliveryId === k && p.status === "cancelled"))
							: prior.length > 0
					)
						deny();
					trial.deliveries.reserve(db, id, proof.grant, text, summary);
					db.prepare("INSERT INTO outgoing VALUES (?,?,?,?,?)").run(
						id,
						delegation,
						proof.grant,
						sha256Hex(text),
						basis,
					);
				}).immediate();
			} finally {
				release();
			}
		} finally {
			db.close();
		}
		const accepted = (await enqueueRevision(t, text, id)) !== false;
		if (!accepted) await trial.deliveries.rejected(id);
		if (!trial.isCurrent(proof.grant)) {
			await trial.deliveries.cancelQueued(proof.grant);
			deny();
		}
		if (retry)
			await appendRevisionNotificationRecords(store, [
				{
					v: 1,
					recordType: "notification_send_attempted",
					notificationId: notification.notificationId,
					idempotencyKey: id,
					attemptedAt: store.now().toISOString(),
					accepted,
					detail: accepted ? "已重新派送改口，等待回读" : "改口未能重新入队",
				},
			]);
		if (!accepted) conflict();
	}
	const isManaged = async (workspace: string, taskId: string) => {
		if (!workspaces.has(workspace)) return false;
		const db = openDatabase(journalPath(workspace));
		try {
			const row = db.prepare("SELECT created FROM delegations WHERE task=?").get(taskId) as
				| { created: number | null }
				| undefined;
			if (!row) return false;
			if (row.created === null) return true;
			const board = await loadWorkspaceBoardById(workspace, {
				requireCompleteRead: true,
				requireExistingBoard: true,
			});
			return board.columns.some((c) => c.cards.some((t) => t.id === taskId && t.createdAt === row.created));
		} finally {
			db.close();
		}
	};
	async function checkDelivery(workspace: string, taskId: string, id: string, text: string) {
		if (!workspaces.has(workspace)) return null;
		const db = openDatabase(journalPath(workspace));
		try {
			const row = db
				.prepare(
					"SELECT grant_id,created,basis,digest FROM outgoing o JOIN delegations d ON d.id=o.delegation WHERE o.id=? AND d.task=? AND started=1",
				)
				.get(id, taskId) as { grant_id: string; created: number; basis: string; digest: string } | undefined;
			if (!row || row.digest !== sha256Hex(text) || authority.current(admin) !== row.grant_id) return null;
			if (
				trial &&
				(!(await trial.hasReceived(row.grant_id)) ||
					!trial.matches({ workspaceId: workspace, taskId, taskCreatedAt: row.created }))
			)
				return null;
			const board = await loadWorkspaceBoardById(workspace, {
				requireCompleteRead: true,
				requireExistingBoard: true,
			});
			if (
				!board.columns.some((c) =>
					c.cards.some(
						(card) =>
							card.id === taskId &&
							card.createdAt === row.created &&
							card.agentId === "codex" &&
							!card.taskShelvingState?.isShelved &&
							(!trial || !card.taskPeerInstanceOwnershipTransfer) &&
							!isTaskCardMovedOutToPeerInstance(card) &&
							c.id !== "trash" &&
							c.id !== "backlog",
					),
				)
			)
				return null;
			const basis =
				trial && id.startsWith("user-intent-")
					? (await revision({ workspaceId: workspace, taskId, taskCreatedAt: row.created }, { id, text })).basis
					: JSON.stringify(await readBasis(workspace, taskId, row.created));
			if (basis !== row.basis || (trial && !trial.isCurrent(row.grant_id))) return null;
			const acquire = () => {
				if (trial && !trial.isCurrent(row.grant_id)) deny();
				return authority.beginDelivery(admin, row.grant_id);
			};
			return Object.assign(acquire, { trial: !!trial });
		} catch (error) {
			if (error instanceof TRPCError) return null;
			throw error;
		} finally {
			db.close();
		}
	}
	const authorized = (proof: Credential) => {
		const current = () => {
			try {
				authority.confirm(proof);
				if (trial && !trial.isCurrent(proof.grant)) return false;
				return true;
			} catch {
				return false;
			}
		};
		if (!current()) return deny();
		return {
			async retryRevision(delegationId: string, reference: string, requestId: string) {
				if (!current() || !configuration.trial) deny();
				await submitRevision(proof, delegationId, configuration.trial.task, { reference, requestId });
			},
			cockpit(producer?: CockpitWriteGrant): CockpitWriteGrant {
				if (trial) deny();
				// 主持者只能呈报矛盾。交回、部署材料还必须持有对应生产方的授权。
				return {
					role: producer?.role ?? "chair",
					isCurrent: (input) => {
						if (!current() || input.instanceId !== instanceId) return false;
						if ("producer" in input)
							return (
								workspaces.has(input.workspaceId) &&
								producer?.role === input.producer &&
								producer.isCurrent(input)
							);
						return (
							input.delegations.every((d) => workspaces.has(d.workspaceId)) &&
							(!producer || producer.isCurrent(input))
						);
					},
					commit: (write) => {
						try {
							return authority.withGrant(proof, () => (producer?.commit ? producer.commit(write) : write()));
						} catch (error) {
							if (!current()) deny();
							throw error;
						}
					},
				};
			},
			async write(ctx: WriteContext, scope: RuntimeTrpcWorkspaceScope, input: ChairRequest): Promise<ChairReceipt> {
				const workspace = scope.workspaceId;
				if (!current() || !workspaces.has(workspace) || input.workspaceId !== workspace) deny();
				trial?.guard(proof, input);
				const journal = journalPath(workspace);
				const hash = sha256Hex(JSON.stringify(input));
				const evidence = { ...ctx.kanbanRequestOriginActorEvidence, verifiedChairOperation: input.operationId };
				if (input.kind === "create") {
					assertPrompt(input.title);
					assertPrompt(input.prompt);
				}
				if (input.kind === "reissue") assertPrompt(input.prompt);
				if (input.kind === "send") {
					if (trial && !(await trial.hasReceived(proof.grant))) conflict();
					assertPrompt(input.text);
					if (input.text.startsWith("/")) deny();
				}
				try {
					const write = async () => {
						const log = openDatabase(journal);
						try {
							const found = log
								.prepare("SELECT digest,response FROM operations WHERE id=?")
								.get(input.operationId) as { digest: string; response: string | null } | undefined;
							if (found) {
								if (found.digest !== hash) conflict();
								if (found.response && input.kind !== "send") return receipt.parse(JSON.parse(found.response));
							}
							const prior = log.prepare("SELECT * FROM delegations WHERE id=?").get(input.delegationId) as
								| { task: string | null; created: number; settings: string; started: number }
								| undefined;
							const reserve = () =>
								log.prepare("INSERT INTO operations(id,digest) VALUES (?,?)").run(input.operationId, hash);
							const finish = (value: ChairReceipt) => {
								log.prepare("UPDATE operations SET response=? WHERE id=?").run(
									JSON.stringify(value),
									input.operationId,
								);
								return value;
							};
							if (input.kind === "create") {
								if (prior || found) conflict();
								if (!ctx.workspaceApi) deny();
								if (
									answerDecisionReferenceStanding(await getLedger(), input.reference).answer !== "仍是当前版本"
								)
									conflict();
								const reserved =
									(await allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
										requestingWorkspaceId: workspace,
									})) ?? randomUUID().slice(0, 5);
								if (
									(await loadWorkspaceBoardById(workspace, { requireCompleteRead: true })).columns.some((c) =>
										c.cards.some((t) => t.id === reserved),
									)
								)
									conflict();
								log.transaction(() => {
									reserve();
									log.prepare("INSERT INTO prelaunch(delegation,reference) VALUES(?,?)").run(
										input.delegationId,
										input.reference,
									);
									log.prepare("INSERT INTO delegations(id,task) VALUES(?,?)").run(
										input.delegationId,
										reserved,
									);
								}).immediate();
								const { createdBacklogTaskCard: card } = await ctx.workspaceApi.applyKanbanCliTaskBoardMutation(
									scope,
									{
										kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
										backlogTaskCardFieldValuesResolvedByKanbanCli: {
											title: input.title,
											prompt: input.prompt,
											startInPlanMode: input.startInPlanMode,
											baseRef: input.baseRef,
											agentId: "codex",
											workspaceDefaultAgentIdForNewTasks: "codex",
											taskAgentPermissionMode: input.permission,
											worktreeMode: "branch",
											ompAgentSessionTransportForNewTasks: "pty_terminal",
											terminalAgentModelOverrideSettings: { agentId: "codex", modelId: input.modelId },
										},
									},
									evidence,
									{ taskIdAlreadyAllocatedFromGlobalTaskIdentityRegistry: reserved },
								);
								if (card.id !== reserved) conflict();
								return log
									.transaction(() => {
										log.prepare("UPDATE delegations SET task=?,created=?,settings=? WHERE id=?").run(
											card.id,
											card.createdAt,
											settings(card),
											input.delegationId,
										);
										return finish({ taskId: card.id, createdAt: card.createdAt, result: "created" });
									})
									.immediate();
							}
							if (!prior || prior.task !== input.taskId || prior.created !== input.createdAt) conflict();
							const target = { workspaceId: workspace, taskId: input.taskId, taskCreatedAt: input.createdAt };
							const result = { taskId: input.taskId, createdAt: input.createdAt };
							const pending = log
								.prepare("SELECT * FROM prelaunch WHERE delegation=?")
								.get(input.delegationId) as
								| { operation: string | null; desired: string | null; reference: string }
								| undefined;
							if (
								!pending ||
								(pending.operation && (pending.operation !== input.operationId || input.kind !== "reissue"))
							)
								conflict();
							const verifyCard = async () => {
								const board = await loadWorkspaceBoardById(workspace, {
									requireCompleteRead: true,
									requireExistingBoard: true,
								});
								const card = board.columns.flatMap((c) => c.cards).find((c) => c.id === input.taskId);
								if (
									!card ||
									card.createdAt !== input.createdAt ||
									card.agentId !== "codex" ||
									(trial && card.taskPeerInstanceOwnershipTransfer) ||
									isTaskCardMovedOutToPeerInstance(card) ||
									card.taskShelvingState?.isShelved ||
									board.columns.some((c) => c.id === "trash" && c.cards.includes(card)) ||
									(prior.started !== 1 &&
										(trial ? trialSettings(card) : settings(card)) !== prior.settings &&
										settings(card) !== pending.desired)
								)
									conflict();
								return card;
							};
							const basis = (allowEmpty = false) =>
								readBasis(workspace, input.taskId, input.createdAt, allowEmpty);
							const original = await verifyCard();
							if (input.kind === "reissue") {
								const from = parseDecisionReference(input.from);
								const to = parseDecisionReference(input.to);
								if (
									(found && !pending.operation) ||
									pending.reference !== input.from ||
									prior.started ||
									!from ||
									!to ||
									from.decisionId !== to.decisionId ||
									to.version <= from.version
								)
									conflict();
								const file = recordsPaths.taskDecisionDependencies(store.rootDirectory);
								return await store.withFileLock(file, () =>
									store.withFileLock(recordsPaths.decisionChanges(store.rootDirectory), async () => {
										const ledger = await getLedger();
										const stored = await loadTaskDecisionDependencies(store);
										const previous = stored.dependencies.filter(
											(d) =>
												d.task.workspaceId === workspace &&
												d.task.taskId === target.taskId &&
												d.task.taskCreatedAt === target.taskCreatedAt,
										);
										const registered = previous.find((d) => d.decisionId === from.decisionId);
										if (
											stored.skippedRecordCount ||
											(registered &&
												registered.version !== from.version &&
												(!found || registered.version !== to.version)) ||
											(answerDecisionReferenceStanding(ledger, input.to).answer !== "仍是当前版本" &&
												!(
													found &&
													pending.operation &&
													answerDecisionReferenceStanding(ledger, input.to).answer === "已被取代"
												))
										)
											conflict();
										const desired = pending.desired ?? settings({ ...original, prompt: input.prompt });
										if (!found)
											log.transaction(() => {
												reserve();
												log.prepare("UPDATE prelaunch SET operation=?,desired=? WHERE delegation=?").run(
													input.operationId,
													desired,
													input.delegationId,
												);
											}).immediate();
										// 显式提交启动 Agent 字段，复用所属端按卡串行、锁内核验 Backlog 和两份会话历史的路径。
										const changed = await ctx.taskCardActionApi.updateTaskCardFieldValues(
											scope,
											{
												taskId: input.taskId,
												expectedTaskIncarnationCreatedAtEpochMs: input.createdAt,
												expectedTaskTitleAndPromptForAiNameBackfill: {
													title: original.title,
													prompt: original.prompt,
												},
												taskCardFieldUpdate: {
													taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
													taskCardFieldValuePatch: { agentId: "codex", prompt: input.prompt },
												},
											},
											evidence,
										);
										const card = changed.taskCardSnapshotAfterAction.taskCard;
										if (card.prompt !== input.prompt || settings(card) !== desired) conflict();
										await writeEmptyMarkerFile(
											recordsPaths.gateTaskMarker(store.rootDirectory, input.taskId),
										);
										if (registered?.version !== to.version)
											await appendRecordLines(file, [
												{
													v: 1,
													recordType: "dependency_declared",
													task: target,
													decisionId: to.decisionId,
													version: to.version,
													prelaunch: registered
														? { fromVersion: from.version, operationId: input.operationId }
														: undefined,
													declaredAt: store.now().toISOString(),
												},
											]);
										return log
											.transaction(() => {
												log.prepare(
													"UPDATE prelaunch SET operation=NULL,desired=NULL,reference=? WHERE delegation=?",
												).run(input.to, input.delegationId);
												log.prepare("UPDATE delegations SET settings=? WHERE id=?").run(
													settings(card),
													input.delegationId,
												);
												return finish({
													...result,
													result: "reissued",
													references: [
														input.to,
														...previous
															.filter((r) => r.decisionId !== to.decisionId)
															.map((r) => `${r.decisionId}@${r.version}`),
													].sort(),
												});
											})
											.immediate();
									}),
								);
							}
							if (input.kind === "register") {
								if (!prior.started && !input.references.includes(pending.reference)) conflict();
								await ensureRecordsRoot(store);
								await basis(true);
								if (!current()) deny();
								if (!found) reserve();
								// declare 在依赖文件写锁内调用 loader。预览到落盘之间若已有其他卡引用，不得继续登记。
								await declareTaskDecisionDependencies(
									store,
									trial
										? async () => {
												const ledger = await getExclusiveLedger(pending.reference);
												if (!current()) deny();
												return ledger;
											}
										: getLedger,
									target,
									input.references,
								);
								const references = await basis();
								if (!input.references.every((r) => references.includes(r))) conflict();
								return finish({ ...result, result: "registered", references });
							}
							const references = await basis();
							if (JSON.stringify([...input.references].sort()) !== JSON.stringify(references)) conflict();
							if (input.kind === "start") {
								if (prior.started || found || !references.includes(pending.reference)) conflict();
								const firstPrompt = async (card: RuntimeBoardCard) => {
									if (!trial) return "";
									const ledger = await getExclusiveLedger(pending.reference);
									const selected = parseDecisionReference(pending.reference);
									const current = selected && answerCurrentDecision(ledger, selected.decisionId)?.current;
									if (!current) conflict();
									return trial.prepareStart(card, pending.reference, current.content);
								};
								const prompt = await firstPrompt(original);
								const reserveStart = () =>
									log
										.transaction(() => {
											trial?.guard(proof, input);
											reserve();
											trial?.reserveStart(log, input.operationId, prompt);
											log.prepare("UPDATE delegations SET started=-1 WHERE id=?").run(input.delegationId);
										})
										.immediate();
								if (trial) authority.withGrant(proof, reserveStart);
								else reserveStart();
								const started = await ctx.taskCardActionApi.startTaskCardAgentSessionMovingItIntoInProgress(
									scope,
									{ taskId: input.taskId, expectedTaskIncarnationCreatedAtEpochMs: input.createdAt },
									evidence,
									async () => {
										const card = await verifyCard();
										if (trial && (await firstPrompt(card)) !== prompt) conflict();
										if (configuration.trial && !(await configuration.trial.hostingReady())) deny();
										if (JSON.stringify(await basis()) !== JSON.stringify(references)) conflict();
										if (!current()) deny();
									},
								);
								if (started.agentSessionStartOutcome !== "agent_session_started") conflict();
								if (!current()) deny();
								return log
									.transaction(() => {
										log.prepare("UPDATE delegations SET started=1 WHERE id=?").run(input.delegationId);
										return finish({ ...result, result: "started" });
									})
									.immediate();
							}
							if (prior.started !== 1) conflict();
							const deliveryId = `chair-${input.operationId}`;
							if (found) {
								const record = findTaskMessageInjectionRecord(
									await readTaskMessageInjectionLedger(
										getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspace)),
									),
									input.taskId,
									deliveryId,
								);
								if (
									!record ||
									record.source !== "chief_of_staff" ||
									record.prompt_sha256 !== sha256Hex(input.text) ||
									record.terminal_delivery_status === "delivery_failed" ||
									!log
										.prepare("SELECT 1 FROM outgoing WHERE id=? AND grant_id=?")
										.get(deliveryId, proof.grant) ||
									!record.agent_idle_gated_queue_entry_id ||
									!Object.values(
										(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspace)).entriesByTaskId,
									)
										.flat()
										.some(
											(entry) =>
												entry.queueEntryId === record.agent_idle_gated_queue_entry_id &&
												entry.text === input.text &&
												entry.programmaticInjectionLedgerReceiptLink?.injectionLedgerIdempotencyKey ===
													deliveryId &&
												entry.deliveryState !== "cancelled" &&
												entry.deliveryState !== "settled_failed",
										)
								)
									conflict();
								return finish({ ...result, result: "queued", deliveryId });
							}
							await trial?.deliveries.assertNew(input.text);
							if (!current()) deny();
							log.transaction(() => {
								reserve();
								trial?.deliveries.reserve(log, deliveryId, proof.grant, input.text);
								log.prepare("INSERT INTO outgoing VALUES(?,?,?,?,?)").run(
									deliveryId,
									input.delegationId,
									proof.grant,
									sha256Hex(input.text),
									JSON.stringify(references),
								);
							}).immediate();
							const queued = await ctx.runtimeApi.enqueueAgentIdleGatedProgrammaticTaskChatMessage(
								scope,
								{
									taskId: input.taskId,
									text: input.text,
									source: "chief_of_staff",
									idempotencyKey: deliveryId,
									promptSha256: sha256Hex(input.text),
									maxWaitForAgentIdleMs: 3600000,
									expectedTaskCreatedAt: input.createdAt,
								},
								evidence,
							);
							if (!queued.ok) {
								if (trial && !queued.idempotencyConflict) await trial.deliveries.rejected(deliveryId);
								conflict();
							}
							if (trial && !trial.isCurrent(proof.grant)) {
								await trial.deliveries.cancelQueued(proof.grant);
								deny();
							}
							return finish({ ...result, result: "queued", deliveryId });
						} finally {
							log.close();
						}
					};
					// 首启可能等候准备度复核和真实进程。在短事务中预留，在按卡串行段内复核任期。
					return await (trial && input.kind === "start" ? write() : authority.register(proof, write));
				} catch (error) {
					if (!current()) deny();
					if (error instanceof TRPCError) throw error;
					return conflict();
				}
			},
		};
	};
	const authenticate = (header: unknown) => {
		if (trial) deny();
		return authorized(readProof(header));
	};
	return { authenticate, authorized, isManaged, checkDelivery, trial };
}
