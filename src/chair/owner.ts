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
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { getWorkspaceDirectoryPath, loadWorkspaceBoardById } from "../state/workspace-state";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import {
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
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
	writeEmptyMarkerFile,
} from "../user-intent-records/records-storage";
import type { DependentTask } from "../user-intent-records/task-decision-dependencies";
import {
	declareTaskDecisionDependencies,
	loadTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex, sha256Hex } from "../user-intent-records/utterance-index";
import { type Credential, credential, openDatabase, privateDirectory, RoleAuthority } from "./grant";
import type { LocalAuthority } from "./local";

import { type ChairReceipt, type ChairRequest, receipt } from "./protocol";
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
	enqueueRevision: (task: DependentTask, text: string, key: string) => Promise<void>,
) {
	const identity = await readOrCreatePersistentKanbanInstanceIdentity();
	const instanceId = identity.persistentKanbanInstanceId;
	const workspaces = new Set(
		[configuration.workspaceId, ...(configuration.additionalWorkspaceIds ?? [])].map((w) => key.parse(w)),
	);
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
	configuration.ready({
		instanceId,
		current: () => authority.current(admin),
		replace(host, previous, save) {
			authority.replace(admin, key.parse(host), randomUUID(), previous, save, true);
		},
		revoke: (id) => authority.revoke(admin, id),
		local(proof, checks) {
			authority.confirm(proof);
			const available = async () => {
				authority.confirm(proof);
				return checks.ownerAvailable();
			};
			const verifyTask = async (id: string, t: DependentTask) => {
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
						await authority.register(proof, () => enqueueRevision(t, text, idempotencyKey));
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
					// 巡检从登记到发送均须处于有效任期，读事务允许同一任期并行投递。
					const release = authority.beginDelivery(admin, proof.grant);
					try {
						return await action();
					} finally {
						release();
					}
				},
				readMonitoring: checks.readMonitoring,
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
		const ledger = await loadDecisionLedger(store, index.utterances);
		if (index.unreadableLineCount || ledger.skippedChangeRecordCount) conflict();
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
							!isTaskCardMovedOutToPeerInstance(card) &&
							c.id !== "trash" &&
							c.id !== "backlog",
					),
				)
			)
				return null;
			const refs = await readBasis(workspace, taskId, row.created);
			if (JSON.stringify(refs) !== row.basis) return null;
			return () => authority.beginDelivery(admin, row.grant_id);
		} catch (error) {
			if (error instanceof TRPCError) return null;
			throw error;
		} finally {
			db.close();
		}
	}
	const authenticate = (header: unknown) => {
		const proof = readProof(header);
		const current = () => {
			try {
				authority.confirm(proof);
				return true;
			} catch {
				return false;
			}
		};
		if (!current()) return deny();
		return {
			cockpit(producer?: CockpitWriteGrant): CockpitWriteGrant {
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
			async write(
				ctx: RuntimeTrpcContext,
				scope: RuntimeTrpcWorkspaceScope,
				input: ChairRequest,
			): Promise<ChairReceipt> {
				const workspace = scope.workspaceId;
				if (!current() || !workspaces.has(workspace) || input.workspaceId !== workspace) deny();
				const journal = journalPath(workspace);
				const hash = sha256Hex(JSON.stringify(input));
				const evidence = { ...ctx.kanbanRequestOriginActorEvidence, verifiedChairOperation: input.operationId };
				if (input.kind === "create") {
					assertPrompt(input.title);
					assertPrompt(input.prompt);
				}
				if (input.kind === "reissue") assertPrompt(input.prompt);
				if (input.kind === "send") {
					assertPrompt(input.text);
					if (input.text.startsWith("/")) deny();
				}
				// 与撤权竞争同一目标库写锁。持锁期间旧凭证不能变为已吊销，吊销方只有提交后才可报告切换完成。
				return authority
					.register(proof, async () => {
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
									isTaskCardMovedOutToPeerInstance(card) ||
									card.taskShelvingState?.isShelved ||
									board.columns.some((c) => c.id === "trash" && c.cards.includes(card)) ||
									(prior.started !== 1 &&
										settings(card) !== prior.settings &&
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
								if (!found) reserve();
								await declareTaskDecisionDependencies(store, getLedger, target, input.references);
								const references = await basis();
								if (!input.references.every((r) => references.includes(r))) conflict();
								return finish({ ...result, result: "registered", references });
							}
							const references = await basis();
							if (JSON.stringify([...input.references].sort()) !== JSON.stringify(references)) conflict();
							if (input.kind === "start") {
								if (prior.started || found || !references.includes(pending.reference)) conflict();
								log.transaction(() => {
									reserve();
									log.prepare("UPDATE delegations SET started=-1 WHERE id=?").run(input.delegationId);
								}).immediate();
								const started = await ctx.taskCardActionApi.startTaskCardAgentSessionMovingItIntoInProgress(
									scope,
									{ taskId: input.taskId, expectedTaskIncarnationCreatedAtEpochMs: input.createdAt },
									evidence,
									async () => {
										await verifyCard();
										if (JSON.stringify(await basis()) !== JSON.stringify(references)) conflict();
										if (!current()) deny();
									},
								);
								if (started.agentSessionStartOutcome !== "agent_session_started") conflict();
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
							log.transaction(() => {
								reserve();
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
							if (!queued.ok) conflict();
							return finish({ ...result, result: "queued", deliveryId });
						} finally {
							log.close();
						}
					})
					.catch((error) => {
						if (!current()) deny();
						if (error instanceof TRPCError) throw error;
						return conflict();
					});
			},
		};
	};
	return { authenticate, isManaged, checkDelivery };
}
