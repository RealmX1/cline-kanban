import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyHandling, recoverHandlingRecords } from "../../src/cockpit/handling";
import { identity, monitoringItem } from "../../src/cockpit/projection";
import {
	getRequest,
	handlingDirectory,
	readCockpitEvidenceByRecordId,
	readHandlingRecords,
	storeEvidence,
} from "../../src/cockpit/records";
import { collectItems, createCockpitService } from "../../src/cockpit/service";
import type { CockpitAction, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { cockpitHandleSchema } from "../../src/core/cockpit-contract";
import { readMonitoringProjection } from "../../src/dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../../src/dispatched-work-monitoring/pending-item";
import { createAgentRaisedPendingUserDecisionAnswerDelivery } from "../../src/server/agent-raised-pending-user-decision-answer-delivery";
import {
	readAgentRaisedPendingUserDecisions,
	recordAgentRaisedPendingUserDecision,
} from "../../src/state/agent-raised-pending-user-decision-store";
import { getWorkspaceDirectoryPath, saveWorkspaceState } from "../../src/state/workspace-state";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../src/trpc/app-router";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import { withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

function notice() {
	return pendingItemSchema.parse({
		formatVersion: 1,
		id: "record",
		headline: "校对插图",
		category: "inform",
		subject: {
			instanceId: "home",
			workspaceId: null,
			taskId: null,
			taskCreatedAt: null,
			conversationSessionId: null,
		},
		source: { kind: "rule", ruleId: "message_not_delivered", originIncidentCode: "example" },
		confidence: "certain",
		evidence: [],
		firstDetectedAt: 101,
		detectedAt: 102,
		earliestSignAt: 100,
		lastObservedAt: 103,
		temporaryAction: { state: "none" },
		suggestedNextStep: "核对",
		suggestsNewTask: false,
		status: "open",
		mergeKey: "proof",
		occurrenceCount: 1,
		lastOccurrenceKey: "one",
		waitingOn: { party: "user" },
		facts: { variant: "delivery_unconfirmed" },
	});
}

describe.sequential("驾驶舱严格读取", () => {
	it("观察不换版，复发换发生，关闭后再开换外显身份，告知不进待决", () => {
		const p = notice();
		const a = monitoringItem(p, "home", 111);
		expect(a.section).toBe("notice");
		expect(a.deliveryOutcome).toBe("unknown");
		expect(monitoringItem({ ...p, lastObservedAt: 999 }, "home", 1000).revision).toBe(a.revision);
		const b = monitoringItem(
			{ ...p, occurrenceCount: 2, lastOccurrenceKey: "two", facts: { variant: "proven_not_written" } },
			"home",
			222,
		);
		expect(b.itemId).toBe(a.itemId);
		expect(b.occurrenceId).not.toBe(a.occurrenceId);
		expect(b.deliveryOutcome).toBe("not_delivered");
		expect(monitoringItem({ ...p, reopenedGeneration: "another" }, "home", 300).itemId).not.toBe(a.itemId);
	});
	it("超过 500 条仍完整计数，旧修订与错误发生不可跳转", async () => {
		const items = Array.from({ length: 503 }, (_, i) => monitoringItem({ ...notice(), id: String(i) }, "home", 210));
		const service = createCockpitService(async () => ({ items, sources: [] }));
		const list = await service.listItems({ section: "notice" });
		expect(list.counts.notice).toBe(503);
		expect((await service.listItems({ section: "notice", offset: 500, version: list.version })).rows).toHaveLength(3);
		expect((await service.listItems({ section: "notice", offset: 49, version: list.version })).offset).toBe(0);
		expect((await service.listItems({ around: items[501]?.itemId })).offset).toBe(500);
		const itemId = items[0]?.itemId ?? "";
		expect(await service.getItem({ itemId, revision: identity("changed") })).toBeNull();
		expect(await service.getItem({ itemId, occurrenceId: identity("different") })).toBeNull();
	});
	it("两项目同名提问不合并，损坏不会保全写盘或清空其他项目", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const first = await register("studio");
			const second = await register("library");
			for (const { workspaceId } of [first, second])
				await recordAgentRaisedPendingUserDecision(workspaceId, {
					workspaceId,
					taskId: "book",
					decisionId: "cover",
					decisionKind: "ordinary_user_question",
					agentId: "claude",
					sessionTransport: "pty_terminal",
					questionMarkdown: "选哪张封面？",
					options: [],
					allowsFreeformAnswer: true,
					askedAt: 100,
					graceDeadlineAt: null,
					originRuntimeSessionIncarnationId: null,
					originTurnSequence: 1,
					sourceHarnessSignal: "example",
				});
			const load = () => collectItems(() => []);
			const list = await load();
			const ids = list.items.filter((i) => i.source === "native").map((i) => i.itemId);
			expect(new Set(ids).size).toBe(2);
			const dir = getWorkspaceDirectoryPath(first.workspaceId);
			const file = join(dir, "agent-raised-pending-user-decisions.json");
			await writeFile(file, "{");
			const before = await readdir(dir);
			const result = await load();
			expect(result.sources).toContainEqual(
				expect.objectContaining({ workspaceId: first.workspaceId, status: "unavailable" }),
			);
			expect(result.items.some((i) => i.workspaceId === second.workspaceId)).toBe(true);
			expect(await readFile(file, "utf8")).toBe("{");
			expect(await readdir(dir)).toEqual(before);
			await writeFile(join(dir, "pending-items.json"), "null");
			await expect(readMonitoringProjection(dir)).rejects.toThrow();
			expect(await readFile(join(dir, "pending-items.json"), "utf8")).toBe("null");
		}));
});

function browser(service: ReturnType<typeof createCockpitService>) {
	const context = {
		requestedWorkspaceId: null,
		workspaceScope: null,
		peerKanbanInstanceAccessorPrincipal: null,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
		},
		hasBrowserRequestOriginHeaders: true,
		hasTrustedBrowserOriginForQuotaControlPlane: true,
		webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
		hasVerifiedBrowserUiSessionCookie: true,
		cockpit: service,
		cockpitSessionId: "browser",
	} as unknown as RuntimeTrpcContext;
	return { context, client: runtimeAppRouter.createCaller(context).cockpit };
}
describe.sequential("驾驶舱处理与本人证据", () => {
	it("拒绝非本人、带项目头的访问与批量操作", async () => {
		const service = createCockpitService(async () => ({ items: [], sources: [] }));
		const { context, client } = browser(service);
		await expect(client.listItems({})).resolves.toMatchObject({ protocol: 1, rows: [] });
		for (const patch of [
			{ requestedWorkspaceId: "book" },
			{ hasVerifiedBrowserUiSessionCookie: false },
			{ authenticatedViaInternalCliTokenOnly: true },
			{ webUiPageLoadRequestOriginNonceBrowserSessionBound: false },
		]) {
			const caller = runtimeAppRouter.createCaller({ ...context, ...patch }).cockpit;
			await expect(caller.listItems({})).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(cockpitHandleSchema.safeParse([{ kind: "answer" }]).success).toBe(false);
		service.dispose();
	});
	it("两端并发评论和留中、到期、刷新、重试与原生整组提交共用同一份证据", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, path } = await register("paper");
			const card = {
				id: "book",
				title: "装帧",
				createdAt: 1,
				updatedAt: 1,
				prompt: "试印",
				baseRef: "main",
				startInPlanMode: false,
			};
			await saveWorkspaceState(path, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: {
					columns: [
						{ id: "backlog", title: "Backlog", cards: [] },
						{ id: "in_progress", title: "In Progress", cards: [card] },
						{ id: "review", title: "Review", cards: [] },
						{ id: "validation", title: "Validation", cards: [] },
						{ id: "trash", title: "Done", cards: [] },
					],
				},
				sessions: {},
			});
			await recordAgentRaisedPendingUserDecision(workspaceId, {
				workspaceId,
				taskId: "book",
				decisionId: "paper-1",
				agentId: "claude",
				sessionTransport: "pty_terminal",
				decisionKind: "ordinary_user_question",
				questionMarkdown: "用哪种纸？",
				options: [{ optionId: "matte", label: "哑光" }],
				allowsFreeformAnswer: false,
				askedAt: 100,
				graceDeadlineAt: null,
				originRuntimeSessionIncarnationId: "original",
				originTurnSequence: 1,
				sourceHarnessSignal: "fixture",
			});
			let deliveries = 0;
			const live = {
				taskId: "book",
				agentId: "claude",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "question",
				runtimeSessionIncarnationId: "original",
			} as RuntimeTaskSessionSummary;
			const service = createCockpitService(
				() => collectItems(() => [live]),
				async (id, body, evidence) =>
					createAgentRaisedPendingUserDecisionAnswerDelivery({
						submission: evidence,
						ensureTaskSessionReadyForDelivery: async () => true,
						deliverTaskSessionInput: async () => {
							deliveries++;
							return true;
						},
					}).answerPendingUserDecision({ ...body, workspaceId: id }),
			);
			try {
				const { client } = browser(service);
				const initial = await client.listItems({});
				const row = initial.rows[0];
				if (!row) throw new Error("未取得本机待答");
				const item = await client.getItem({ itemId: row.itemId });
				if (!item?.questionId) throw new Error("无问题");
				expect(item.capabilities).toContain("answer");
				const target = {
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					questionId: item.questionId,
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
					channel: "cockpit" as const,
				};
				const comment: CockpitAction = {
					...target,
					kind: "comment",
					requestId: randomUUID(),
					partId: "type",
					text: "看一下成本",
				};
				const hold: CockpitAction = {
					...target,
					kind: "hold",
					requestId: randomUUID(),
					revisitAt: Date.now() + 3600000,
					timeZone: "UTC",
				};
				const changed = client.waitForChange({ generation: initial.generation });
				const [record] = await Promise.all([client.handleItem(comment), client.handleItem(hold)]);
				expect(await changed).not.toBe(initial.generation);
				expect(await client.handleItem(comment)).toEqual(record);
				await expect(client.handleItem({ ...comment, text: "其他内容" })).rejects.toThrow();
				const held = await client.getItem({ itemId: item.itemId });
				expect(held?.section).toBe("held");
				expect(held?.comments[0]?.partId).toBe("type");
				const due = applyHandling(
					{ ...item, comments: [], capabilities: [...item.capabilities] },
					readHandlingRecords(),
					hold.revisitAt + 1,
				);
				expect(due.section).toBe("pending");
				expect(due.revisitAt).toBeNull();
				expect(due.handlingVersion).not.toBe(item.handlingVersion);
				const abandoned = randomUUID();
				const abandonedRecord = randomUUID();
				storeEvidence(
					{
						actor: { instanceId: null, sessionId: "fixture", kind: "browser" },
						action: {
							...target,
							kind: "answer",
							requestId: abandoned,
							orderedQuestionAnswers: [
								{ decisionQuestionId: "question-0", selectedOptionIds: ["matte"], freeformText: null },
							],
						},
						question: item.question,
						answers: [],
						receipt: {
							...record,
							recordId: abandonedRecord,
							requestId: abandoned,
							kind: "answer",
							deliveryOutcome: "pending",
						},
					},
					workspaceId,
				);
				await recoverHandlingRecords();
				expect(getRequest(abandoned)?.evidence.receipt.result).toBe("cancelled");
				expect(readCockpitEvidenceByRecordId(abandonedRecord)).toBeNull();
				await expect(client.handleItem({ ...hold, requestId: randomUUID() })).rejects.toThrow();
				if (!held) throw new Error();
				const resumed = await client.handleItem({
					...target,
					kind: "resume",
					requestId: randomUUID(),
					expectedHandlingVersion: held.handlingVersion,
				});
				const answer: CockpitAction = {
					...target,
					expectedHandlingVersion: resumed.handlingVersion,
					kind: "answer",
					channel: "conversation",
					requestId: randomUUID(),
					orderedQuestionAnswers: [
						{ decisionQuestionId: "question-0", selectedOptionIds: ["matte"], freeformText: null },
					],
				};
				await expect(
					client.handleItem({
						...answer,
						requestId: randomUUID(),
						orderedQuestionAnswers: [
							{ decisionQuestionId: "bad", selectedOptionIds: ["matte"], freeformText: null },
						],
					}),
				).rejects.toThrow();
				const receipt = await client.handleItem(answer);
				expect(receipt.deliveryOutcome).toBe("delivered");
				expect((await client.handleItem(answer)).recordId).toBe(receipt.recordId);
				expect(
					(await browser(service).client.getHandlingResult({ itemId: item.itemId, requestId: answer.requestId }))
						?.recordId,
				).toBe(receipt.recordId);
				expect(deliveries).toBe(1);
				expect(await client.listRecentHandlingRequests()).toHaveLength(5);
				const db = new Database(join(handlingDirectory(), "handling.sqlite"));
				try {
					db.prepare("UPDATE records SET committed=0 WHERE request_id=?").run(answer.requestId);
				} finally {
					db.close();
				}
				expect(readCockpitEvidenceByRecordId(receipt.recordId)).toBeNull();
				await recoverHandlingRecords();
				expect(readCockpitEvidenceByRecordId(receipt.recordId)?.receipt.deliveryOutcome).toBe("delivered");
				const panel = createAgentRaisedPendingUserDecisionAnswerDelivery({
					ensureTaskSessionReadyForDelivery: async () => true,
					deliverTaskSessionInput: async () => {
						throw new Error("不得重复发送");
					},
				});
				const retry = {
					workspaceId,
					decisionId: "paper-1",
					orderedQuestionAnswers: answer.orderedQuestionAnswers,
					selectedOptionIds: ["matte"],
					freeformText: null,
				};
				expect((await panel.answerPendingUserDecision(retry)).ok).toBe(true);
				expect(
					(
						await panel.answerPendingUserDecision({
							...retry,
							orderedQuestionAnswers: [{ ...answer.orderedQuestionAnswers[0], selectedOptionIds: ["other"] }],
						})
					).ok,
				).toBe(false);

				expect(readCockpitEvidenceByRecordId(receipt.recordId)?.answers[0]?.options).toEqual([
					{ optionId: "matte", label: "哑光" },
				]);
				const missing = randomUUID();
				expect(await client.getHandlingResult({ itemId: item.itemId, requestId: missing })).toBeNull();
				const cancelled = await client.handleItem({ ...target, kind: "cancelUnreceived", requestId: missing });
				expect(cancelled.result).toBe("cancelled");
				await expect(client.handleItem({ ...comment, requestId: missing })).rejects.toThrow();
				const [saved] = await readAgentRaisedPendingUserDecisions(workspaceId);
				expect(saved?.cockpitAnswer?.answers[0]?.labels).toEqual(["哑光"]);
				expect(saved?.cockpitAnswer?.actor.kind).toBe("browser");
				expect((await client.getItem({ itemId: item.itemId }))?.section).toBe("handled");
			} finally {
				service.dispose();
			}
		}));
});
