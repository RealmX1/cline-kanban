import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
	confirmAnswer,
	handlingDirectory,
	listConfirmedCockpitRecords,
	readCockpitEvidenceByRecordId,
	recentReceipts,
	storeEvidence,
	updateReceipt,
} from "../../src/cockpit/records";
import { type CockpitProviders, type CockpitWriteGrant, registerSource } from "../../src/cockpit/registry";
import { collectItems, createCockpitService } from "../../src/cockpit/service";
import type { CockpitConflict, CockpitEvidence, CockpitMaterial } from "../../src/core/api-contract";
import { getPostDeployVerificationStatePath } from "../../src/deployment/post-deploy-verification-state";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { saveWorkspaceState } from "../../src/state/workspace-state";
import { runtimeAppRouter } from "../../src/trpc/app-router";
import { collectCockpitRecord } from "../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage, recordsPaths } from "../../src/user-intent-records/records-storage";
import { sha256Hex } from "../../src/user-intent-records/utterance-index";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import { browser } from "./cockpit-browser-fixture";
import { type RegisterIsolatedWorkspace, withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

function evidence(kind: "comment" | "answer" | "cancelUnreceived" = "comment"): CockpitEvidence {
	const requestId = randomUUID();
	const target = {
		itemId: "art",
		occurrenceId: "edition",
		expectedRevision: "print",
		expectedHandlingVersion: "open",
		requestId,
		channel: "cockpit" as const,
	};
	return {
		actor: { sessionId: "browser", instanceId: "local", kind: "browser" },
		action:
			kind === "comment"
				? { ...target, kind, text: "校稿" }
				: kind === "answer"
					? {
							...target,
							kind,
							questionId: "paper",
							orderedQuestionAnswers: [
								{ decisionQuestionId: "cover", selectedOptionIds: ["blue"], freeformText: null },
							],
						}
					: { ...target, kind },
		receipt: {
			itemId: "art",
			occurrenceId: "edition",
			revision: "print",
			handlingVersion: "seen",
			requestId,
			channel: "cockpit",
			kind,
			recordId: randomUUID(),
			recordedAt: 42,
			deliveryOutcome: "not_applicable",
			result: kind === "cancelUnreceived" ? "cancelled" : "recorded",
		},
		answers: [],
		question: null,
	};
}

describe.sequential("本人记录按确认号补读", () => {
	it("迟确认、取消、重复确认和超过 50 条记录，关闭重开连接不跳号", () =>
		withIsolatedWorkspaceHome(async () => {
			expect(listConfirmedCockpitRecords()).toEqual({ records: [], hasMore: false, nextCursor: null });
			const pending = evidence("answer"),
				late = evidence("answer");
			storeEvidence(pending, "studio");
			storeEvidence(late, "studio");
			storeEvidence(evidence("cancelUnreceived"));
			const ids = Array.from({ length: 107 }, () => {
				const e = evidence();
				storeEvidence(e);
				return e.receipt.recordId;
			});
			expect(recentReceipts()).toHaveLength(50);
			const first = listConfirmedCockpitRecords({ limit: 50 });
			expect(first.hasMore).toBe(true);
			expect(first.records.map((r) => r.recordId)).toEqual(ids.slice(0, 50));
			confirmAnswer(pending.receipt.requestId);
			confirmAnswer(pending.receipt.requestId);
			updateReceipt({ ...late.receipt, deliveryOutcome: "unknown" });
			updateReceipt({ ...pending.receipt, result: "superseded" });
			const last = listConfirmedCockpitRecords({ afterCursor: first.nextCursor });
			expect(last.hasMore).toBe(false);
			const all = [...first.records, ...last.records];
			expect(all.map((r) => r.recordId)).toEqual([...ids, pending.receipt.recordId, late.receipt.recordId]);
			expect(all.map((r) => r.recordNumber)).toEqual(all.map((_, i) => i + 1));
			expect(listConfirmedCockpitRecords({ afterCursor: last.nextCursor })).toEqual({
				records: [],
				hasMore: false,
				nextCursor: last.nextCursor,
			});
			expect(readCockpitEvidenceByRecordId(pending.receipt.recordId)?.receipt.result).toBe("superseded");
			expect(() => listConfirmedCockpitRecords({ afterCursor: "v1:1:other" })).toThrow();
			expect(() => listConfirmedCockpitRecords({ afterCursor: "v1:01:other" })).toThrow();
			expect(() => listConfirmedCockpitRecords({ limit: 501 })).toThrow();
			const db = new Database(join(handlingDirectory(), "handling.sqlite"));
			try {
				db.prepare("DELETE FROM confirmations WHERE number=52").run();
			} finally {
				db.close();
			}
			expect(() => listConfirmedCockpitRecords({ afterCursor: first.nextCursor })).toThrow(/缺口/);
		}));
	it("升级旧库只编号已确认项，取消不占号，原始证据不变", () =>
		withIsolatedWorkspaceHome(async () => {
			await mkdir(handlingDirectory(), { recursive: true });
			const db = new Database(join(handlingDirectory(), "handling.sqlite"));
			const early = evidence("answer"),
				comment = evidence(),
				cancel = evidence("cancelUnreceived");
			try {
				db.exec(
					"CREATE TABLE records(request_id TEXT PRIMARY KEY,record_id TEXT UNIQUE,item_id TEXT,kind TEXT,evidence TEXT,workspace TEXT,committed INTEGER)",
				);
				for (const e of [early, cancel, comment])
					db.prepare("INSERT INTO records VALUES(?,?,?,?,?,?,?)").run(
						e.action.requestId,
						e.receipt.recordId,
						e.action.itemId,
						e.action.kind,
						JSON.stringify(e),
						null,
						e === early ? 0 : 1,
					);
			} finally {
				db.close();
			}
			const first = listConfirmedCockpitRecords();
			expect(first.records.map((r) => r.recordId)).toEqual([comment.receipt.recordId]);
			confirmAnswer(early.receipt.requestId);
			expect(listConfirmedCockpitRecords({ afterCursor: first.nextCursor }).records).toMatchObject([
				{ recordNumber: 2, recordId: early.receipt.recordId },
			]);
			expect(readCockpitEvidenceByRecordId(comment.receipt.recordId)).toEqual(comment);
		}));
});

const at = "2025-01-15T09:00:00.000Z";
const text = "样书只印一册";
const original = {
	v: 1,
	recordType: "utterance",
	utteranceId: "claude:print#edition",
	device: "desk",
	agent: "claude",
	nativeSessionId: "print",
	messageId: "edition",
	dedupKey: "print",
	utteredAt: at,
	kind: "typed",
	channel: "terminal",
	text,
	textSha256: sha256Hex(text),
	spans: [],
	question: null,
	kanbanTask: null,
	transcript: { path: "/fixtures/paper", startLine: 1 },
	redactionPolicyVersion: "test",
	classifierVersion: 1,
	collectedAt: at,
};
const decision = {
	v: 1,
	recordType: "decision_version",
	decisionId: "D-abcd",
	version: 1,
	content: text,
	strength: "stated_on_its_own",
	quotes: [{ source: "utterance_index", utteranceId: original.utteranceId, quoteText: text }],
	reason: "first_issue",
	recordedBy: null,
	recordedAt: at,
};
const patrol = {
	v: 1,
	recordType: "pending_item_observed",
	itemId: "P-book",
	mergeKey: "print",
	summary: "待复核装帧",
	category: "要决定",
	subject: { device: "desk", workspaceId: null, taskId: null, sessionId: null },
	source: "用纸",
	evidence: "清单",
	confidence: "确定",
	observedAt: at,
	earliestSignAt: null,
	mitigation: "未处置",
	nextStep: "查看提案",
	state: "未处理",
	waitingOn: "流程",
	decisionRequest: { question: "试印几册？", recommendation: "一册", basisReferences: ["D-abcd@1"] },
};
function line(row: object) {
	return `${JSON.stringify(row)}\n`;
}
async function withSources(run: (root: string, register: RegisterIsolatedWorkspace) => Promise<void>) {
	return withIsolatedWorkspaceHome(async (register) => {
		const root = join(homedir(), "print-fixture");
		vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", root);
		try {
			await mkdir(recordsPaths.utteranceDirectory(root), { recursive: true });
			await writeFile(recordsPaths.formatVersion(root), JSON.stringify({ formatVersion: 1 }));
			await writeFile(recordsPaths.utteranceMonthFile(root, "2025-01"), line(original));
			await writeFile(recordsPaths.decisionChanges(root), line(decision));
			await readOrCreatePersistentKanbanInstanceIdentity();
			await run(root, register);
		} finally {
			vi.unstubAllEnvs();
		}
	});
}
async function studio(register: RegisterIsolatedWorkspace) {
	const { workspaceId, path } = await register("studio");
	const card = {
		id: "folio",
		title: "校稿",
		createdAt: 1,
		updatedAt: 1,
		prompt: "试印样本",
		baseRef: "main",
		startInPlanMode: false,
	};
	await saveWorkspaceState(path, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
		board: {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [card] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
		},
		sessions: {},
	});
	return { workspaceId, taskId: card.id, taskCreatedAt: card.createdAt };
}
const instance = async () => (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;

describe.sequential("驾驶舱核验与严格来源", () => {
	it("撤回时间损坏只隔离决定，已登记空项目不影响巡查", () =>
		withSources(async (root, register) => {
			await register("empty");
			await appendFile(
				recordsPaths.decisionChanges(root),
				line({
					v: 1,
					recordType: "decision_withdrawal",
					decisionId: decision.decisionId,
					quote: decision.quotes[0],
					recordedBy: null,
					recordedAt: "not a date",
				}),
			);
			await writeFile(recordsPaths.pendingItems(root), line(patrol));
			const service = createCockpitService((t) => collectItems(() => [], {}, t));
			try {
				const { client } = browser(service);
				const list = await client.listItems({ section: "review" });
				expect(list.sources).toContainEqual(expect.objectContaining({ source: "决定", status: "unavailable" }));
				expect(list.sources).toContainEqual(expect.objectContaining({ source: "巡查", status: "ok" }));
				expect(list.rows[0]?.headline).toBe(patrol.summary);
			} finally {
				service.dispose();
			}
		}));

	it("通知受理后没读到回执仍是未知，明确未写才显示没送到，重复关闭沿用首条", () =>
		withSources(async (root, register) => {
			const task = await studio(register);
			const p = {
				...patrol,
				category: "告知",
				decisionRequest: null,
				subject: { ...patrol.subject, workspaceId: task.workspaceId, taskId: task.taskId },
				mergeKey: "revision-notification:edition",
			};
			const created = {
				v: 1,
				recordType: "notification_created",
				notificationId: "edition",
				task,
				decisionId: "D-abcd",
				dependedReference: "D-abcd@1",
				changedTo: "D-abcd@2",
				createdAt: at,
			};
			const attempt = {
				v: 1,
				recordType: "notification_send_attempted",
				notificationId: "edition",
				idempotencyKey: "draft",
				attemptedAt: at,
				detail: null,
			};
			const observed = {
				v: 1,
				recordType: "notification_observed",
				notificationId: "edition",
				observedAt: at,
				state: "not_delivered",
				detail: "转录未回读",
			};
			const close = {
				v: 1,
				recordType: "pending_item_closed",
				itemId: p.itemId,
				closedAt: at,
				basis: "有人处理了",
				note: "已核对",
			};
			await writeFile(recordsPaths.pendingItems(root), line(p) + line(close) + line({ ...close, note: "重复关闭" }));
			for (const accepted of [true, false]) {
				await writeFile(
					recordsPaths.revisionNotifications(root),
					[created, created, { ...attempt, accepted }, observed].map(line).join(""),
				);
				const { items } = await collectItems(() => []);
				const row = items.find((i) => i.source === "patrol");
				expect(row?.deliveryOutcome).toBe(accepted ? "unknown" : "not_delivered");
				expect(row?.evidence.find((e) => e.partId === "closure")?.text).toBe("已核对");
			}
		}));

	it("决定与巡查只读，重复观察、跨月撤销、前版定位、坏行隔离", () =>
		withSources(async (root) => {
			const file = recordsPaths.pendingItems(root);
			await writeFile(file, line(patrol));
			const service = createCockpitService((target) => collectItems(() => [], {}, target));
			try {
				const list = await service.listItems({ section: "decisions" });
				expect(list.counts.pending).toBe(0);
				const first = list.rows[0];
				if (!first) throw new Error("缺少版本");
				const visible = await service.listItems({ section: "review" });
				const review = visible.rows[0];
				if (!review) throw new Error("缺少巡查");
				expect((await service.getItem(review))?.related?.[0]?.itemId).toBe(first.itemId);
				await appendFile(file, line({ ...patrol, observedAt: "2025-01-16T12:00:00Z" }));
				const changed = service.waitForChange(visible.generation);
				expect(await changed).not.toBe(visible.generation);
				expect((await service.getItem(review))?.evidence[1]?.text).toContain("2 次");
				expect((await service.listItems({ section: "review" })).version).toBe(visible.version);
				await appendFile(
					recordsPaths.decisionChanges(root),
					line({ ...decision, version: 2, content: "先做彩样", reason: "user_changed_decision" }),
				);
				const revised = (await service.listItems({ refresh: true, section: "decisions" })).rows[0];
				if (!revised) throw new Error("缺少修订");
				expect(revised.itemId).toBe(first.itemId);
				expect(revised.occurrenceId).not.toBe(first.occurrenceId);
				expect((await service.getItem(revised))?.comparison?.before).toBe(text);
				expect((await service.getItem(first))?.historical).toBe(true);
				expect((await service.getItem(first))?.comparison?.afterRevision).toBe("D-abcd@2");
				await writeFile(
					recordsPaths.utteranceMonthFile(root, "2025-02"),
					line({
						v: 1,
						recordType: "retraction",
						utteranceId: original.utteranceId,
						reason: "更正",
						retractedAt: "2025-02-01T00:00:00Z",
					}),
				);
				await service.listItems({ refresh: true });
				expect((await service.getItem(revised))?.evidence.find((e) => e.partId === "quote-0")?.text).toBe(
					"原话已不可核验",
				);
				const bad = `${line(patrol)}{`;
				await writeFile(file, bad);
				const damaged = await service.listItems({ refresh: true, section: "decisions" });
				expect(damaged.complete).toBe(false);
				expect(damaged.rows).toHaveLength(1);
				expect(damaged.sources).toContainEqual(expect.objectContaining({ source: "巡查", status: "unavailable" }));
				expect(await readFile(file, "utf8")).toBe(bad);
			} finally {
				service.dispose();
			}
		}));

	it("交回和部署按受权回执登记，原件有权才读，撤销后不能通过旧链接打开", () =>
		withSources(async (_, register) => {
			const target = await studio(register);
			const content = "已经排版";
			let bytes = Buffer.from(content);
			const providers: CockpitProviders = {
				material: { verify: async (m) => m.receiptId === "signed", original: async () => bytes },
			};
			const grant: CockpitWriteGrant = { role: "handback", isCurrent: () => true };
			const service = createCockpitService((t) => collectItems(() => [], providers, t), undefined, providers);
			const { client, context } = browser(service);
			const producer = runtimeAppRouter.createCaller({
				...context,
				hasVerifiedBrowserUiSessionCookie: false,
				hasBrowserRequestOriginHeaders: false,
				authenticatedViaInternalCliTokenOnly: true,
				registerCockpitSource: (input) => registerSource(input, grant, providers),
				onCockpitSourceChange: service.invalidate,
			}).cockpit;
			try {
				const m: CockpitMaterial = {
					...target,
					instanceId: await instance(),
					candidate: "a".repeat(40),
					producer: "handback",
					state: "confirmed",
					operationId: randomUUID(),
					expectedRevision: null,
					eventAt: 10,
					conclusion: "样本已交回",
					risks: [],
					untested: ["未做压印"],
					receiptId: "signed",
					parts: [
						{
							partId: "print",
							label: "校样",
							text: "共两页",
							original: { kind: "text", sourceId: "draft", version: "initial", sha256: sha256Hex(content) },
						},
					],
				};
				await expect(client.registerMaterial(m)).rejects.toMatchObject({ code: "FORBIDDEN" });
				await expect(producer.registerMaterial({ ...m, taskCreatedAt: 10 })).rejects.toThrow();
				await expect(producer.registerMaterial({ ...m, receiptId: "other" })).rejects.toThrow();
				const first = await producer.registerMaterial(m);
				expect(await producer.registerMaterial(m)).toEqual(first);
				await expect(producer.registerMaterial({ ...m, conclusion: "替换" })).rejects.toThrow();
				const item = await client.getItem(first);
				const partId = item?.evidence.find((e) => e.originalKind)?.partId;
				if (!partId || !item) throw new Error("缺少登记");
				expect(item.sourceStatus).toContain("部署未由此确认");
				const original = { ...first, partId };
				expect(await client.getEvidence(original)).toEqual({ kind: "text", text: content });
				await expect(client.getEvidence({ ...original, ...{ path: "/not-accepted" } })).rejects.toThrow();
				bytes = Buffer.from("不同版本");
				expect(await client.getEvidence(original)).toMatchObject({ reason: "expired" });
				const comment = {
					kind: "comment" as const,
					channel: "cockpit" as const,
					requestId: randomUUID(),
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					expectedRevision: item.revision,
					text: "核对页码",
					partId,
				};
				await expect(client.handleItem({ ...comment, point: { x: 0.2, y: 0.6 } })).rejects.toThrow();
				await client.handleItem(comment);
				const revision = await producer.registerMaterial({
					...m,
					operationId: randomUUID(),
					expectedRevision: first.revision,
					conclusion: "增补封面",
				});
				expect((await client.getItem(first))?.historical).toBe(true);
				expect((await client.getItem(first))?.comparison?.afterRevision).toBe(revision.revision);
				await producer.registerMaterial({
					...m,
					operationId: randomUUID(),
					expectedRevision: revision.revision,
					conclusion: "增补封面",
				});
				const updated = await client.getItem({ itemId: revision.itemId });
				expect(updated?.comparison?.beforeRevision).toBe(first.revision);
				expect(updated?.comparison?.before).toContain(m.conclusion);
				expect(updated?.comments[0]?.revision).toBe(first.revision);
				await expect(client.handleItem({ ...comment, requestId: randomUUID() })).rejects.toThrow();
				const pinned = await client.handleItem({
					...comment,
					historical: true,
					requestId: randomUUID(),
					parentId: updated?.comments[0]?.recordId,
				});
				expect(pinned.revision).toBe(first.revision);
				const lost = randomUUID();
				const cancelled = await client.handleItem({
					kind: "cancelUnreceived",
					requestId: lost,
					channel: "cockpit",
					itemId: first.itemId,
					occurrenceId: first.occurrenceId,
					expectedRevision: first.revision,
					expectedHandlingVersion: item.handlingVersion,
				});
				expect(cancelled.result).toBe("cancelled");
				await expect(client.handleItem({ ...comment, requestId: lost, historical: true })).rejects.toThrow();
				expect((await client.getItem(first))?.comments).toHaveLength(2);
				const deploymentId = randomUUID();
				const deployed = {
					...m,
					producer: "deployment" as const,
					deploymentId,
					operationId: randomUUID(),
					conclusion: "已有部署回执",
				};
				await expect(producer.registerMaterial(deployed)).rejects.toThrow();
				grant.role = "deployment";
				const deployment = await producer.registerMaterial(deployed);
				expect((await client.getItem(deployment))?.related).toContainEqual(
					expect.objectContaining({ relation: "同一候选", itemId: first.itemId }),
				);
				grant.role = "handback";
				await producer.registerMaterial({
					...m,
					operationId: randomUUID(),
					state: "revoked",
					expectedRevision: revision.revision,
				});
				expect(await client.getEvidence(original)).toMatchObject({ reason: "expired" });
				expect((await client.getItem(first))?.evidence).toHaveLength(0);
			} finally {
				service.dispose();
			}
		}));

	it("矛盾核原话和委托，去重、拒绝过期主持者和并发覆盖，本人标注只对本版生效", () =>
		withSources(async (root, register) => {
			const target = await studio(register);
			const c: CockpitConflict = {
				instanceId: await instance(),
				operationId: randomUUID(),
				expectedRevision: null,
				conflictId: "copies",
				branch: "publishing",
				category: "direction",
				confidence: "多半",
				decisionReference: "D-abcd@1",
				quoteIndex: 0,
				from: 1,
				to: 100,
				timeZone: "UTC",
				basis: "只计打样",
				judgment: "印数有出入",
				reason: "核对委托书",
				delegations: [
					{ ...target, sourceId: "order", version: "one" },
					{ ...target, sourceId: "proof", version: "one" },
				],
			};
			const grant: CockpitWriteGrant = { role: "chair", isCurrent: () => true };
			const providers: CockpitProviders = {
				delegation: async (ref) => ({
					...ref,
					initiator: "assistant",
					occurredAt: 12,
					basis: "委托印数确认",
					taskInstanceId: "book",
				}),
			};
			const service = createCockpitService((t) => collectItems(() => [], providers, t), undefined, providers);
			const { client, context } = browser(service);
			try {
				const producer = runtimeAppRouter.createCaller({
					...context,
					hasVerifiedBrowserUiSessionCookie: false,
					hasBrowserRequestOriginHeaders: false,
					authenticatedViaInternalCliTokenOnly: true,
					registerCockpitSource: (input) => registerSource(input, grant, providers),
					onCockpitSourceChange: service.invalidate,
				}).cockpit;
				expect((await client.listItems({ section: "conflicts" })).rows).toHaveLength(0);
				await expect(client.putConflict(c)).rejects.toThrow();
				let reads = 0;
				await expect(
					registerSource(c, { role: "chair", isCurrent: () => ++reads === 1 }, providers),
				).rejects.toThrow();
				await expect(producer.putConflict({ ...c, to: 5 })).rejects.toThrow();
				await expect(producer.putConflict({ ...c, timeZone: "Unknown/Zone" })).rejects.toMatchObject({
					code: "BAD_REQUEST",
				});
				const first = await producer.putConflict(c);
				const item = await client.getConflict({
					conflictId: c.conflictId,
					revision: first.revision,
					partId: "quote",
				});
				expect(item?.href).toContain("conflict=copies&rev=");
				expect((await client.listConflicts({})).rows[0]?.conflictId).toBe(c.conflictId);
				const filtered = await client.listItems({ section: "conflicts", workspaceId: target.workspaceId });
				expect(filtered.counts).toMatchObject({ conflicts: 1, decisions: 1 });
				expect(await client.getConflict({ conflictId: c.conflictId, revision: "missing" })).toBeNull();
				if (!item) throw new Error("缺少矛盾");
				expect(item.evidence.find((e) => e.partId === "count")?.text).toContain("去重 1 张");
				expect(item.evidence.find((e) => e.partId === "quote")?.text).toContain(text);
				expect(item.earliestSignAt).toBe(12);
				expect((await client.listItems({})).unacknowledgedConflicts).toBe(1);
				await client.handleItem({
					kind: "acceptAsIs",
					requestId: randomUUID(),
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					channel: "cockpit",
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
				});
				expect((await client.listItems({})).unacknowledgedConflicts).toBe(0);
				const again = await producer.putConflict({
					...c,
					operationId: randomUUID(),
					expectedRevision: first.revision,
				});
				expect(again).toEqual(first);
				expect((await client.getConflict({ conflictId: c.conflictId }))?.comparison).toBeUndefined();
				const confirmed = listConfirmedCockpitRecords().records[0];
				if (!confirmed) throw new Error("标注未确认");
				expect(
					await collectCockpitRecord(
						createRecordsStorage(root),
						confirmed.recordId,
						readCockpitEvidenceByRecordId,
					),
				).toBe("ignored");
				expect((await client.listItems({})).unacknowledgedConflicts).toBe(0);
				const results = await Promise.allSettled(
					["应核对封面", "应核对底稿"].map((judgment) =>
						producer.putConflict({ ...c, judgment, operationId: randomUUID(), expectedRevision: first.revision }),
					),
				);
				expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
				expect((await client.listItems({})).unacknowledgedConflicts).toBe(1);
				await writeFile(recordsPaths.utteranceMonthFile(root, "2025-01"), "");
				expect(await producer.putConflict(c)).toEqual(first);
				const suspended = await client.listItems({ section: "conflicts", refresh: true });
				expect(suspended.rows[0]?.headline).toContain("判断暂停");
				expect(suspended.unacknowledgedConflicts).toBe(0);
			} finally {
				service.dispose();
			}
		}));

	it("同提交多部署各自定位，排除已延续与移除，不改验证记录", () =>
		withSources(async (_, register) => {
			const target = await studio(register);
			const deploymentId = randomUUID();
			const next = randomUUID();
			const task = {
				taskId: target.taskId,
				taskIncarnationCreatedAtEpochMs: 1,
				columnIdAtMatch: "validation",
				matchedCommits: [],
				inclusionReason: "validation_column",
				checklist: [{ id: "paper", label: "手工核对", checked: false, source: "custom" }],
				verifiedAt: null,
				boardMovedToDoneAt: null,
				pendingConfirmation: null,
				droppedReason: null,
			};
			const group = {
				workspaceId: target.workspaceId,
				deploymentId,
				deployedSourceCommit: "a".repeat(40),
				previousDeployedSourceCommit: "b".repeat(40),
				deployedAtIso: at,
				foldedAtIso: at,
				tasks: [{ ...task, carriedForwardIntoDeploymentId: next }],
			};
			const data = JSON.stringify({
				deploymentGroups: [group, { ...group, deploymentId: next, foldedAtIso: null, tasks: [task] }],
			});
			const file = getPostDeployVerificationStatePath();
			await writeFile(
				file,
				JSON.stringify({
					deploymentGroups: [{ ...group, foldedAtIso: null, tasks: [{ ...task, checklist: [] }] }],
				}),
			);
			expect((await collectItems(() => [])).items.filter((i) => i.source === "verification")).toEqual([]);
			await writeFile(file, data);
			const snapshot = await collectItems(() => []);
			const rows = snapshot.items.filter((i) => i.source === "verification");
			expect(rows).toHaveLength(2);
			const active = rows.find((r) => r.sourceStatus === "待核验");
			const other = { ...task, taskId: "other", verifiedAt: at };
			await writeFile(
				file,
				JSON.stringify({
					deploymentGroups: [group, { ...group, deploymentId: next, foldedAtIso: null, tasks: [task, other] }],
				}),
			);
			const after = await collectItems(() => []);
			expect(after.items.find((i) => i.itemId === active?.itemId)?.revision).toBe(active?.revision);
			await writeFile(file, data);
			expect(rows.some((r) => r.related?.some((i) => i.relation === "核验延续至"))).toBe(true);
			expect(new Set(rows.map((r) => r.itemId)).size).toBe(2);
			expect(rows.filter((r) => r.capabilities.includes("comment"))).toHaveLength(1);
			expect(rows.some((r) => r.sourceStatus === "待核验")).toBe(true);
			expect(rows.some((r) => r.sourceStatus.includes("已延续"))).toBe(true);
			expect(await readFile(file, "utf8")).toBe(data);
			await writeFile(file, "{");
			const failed = await collectItems(() => []);
			expect(failed.sources).toContainEqual(expect.objectContaining({ source: "部署核验", status: "unavailable" }));
			expect(await readFile(file, "utf8")).toBe("{");
		}));
});
