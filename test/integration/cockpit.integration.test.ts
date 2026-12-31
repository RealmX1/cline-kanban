import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { applyHandling, recoverHandlingRecords } from "../../src/cockpit/handling";
import { identity, monitoringItem, nativeItem } from "../../src/cockpit/projection";
import {
	matchesQuestionOwner,
	prepareNativeReturn,
	queuedReplyOwner,
	type ReplyEnqueue,
	taskQuestion,
} from "../../src/cockpit/questions";
import {
	displayReceipt,
	getRequest,
	handlingDirectory,
	readCockpitEvidenceByRecordId,
	readHandlingRecords,
	storeEvidence,
} from "../../src/cockpit/records";
import { collectItems, createCockpitService } from "../../src/cockpit/service";
import {
	type CockpitAction,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
	taskAskFileSchema,
	taskAskRequestSchema,
} from "../../src/core/api-contract";
import { parseAnswerAgentRaisedPendingUserDecisionRequest } from "../../src/core/api-validation";
import { cockpitHandleSchema } from "../../src/core/cockpit-contract";
import {
	applyTerminalDeliveryOutcomeToRecord,
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	withTaskMessageInjectionLedgerLock,
} from "../../src/core/task-message-injection-ledger";
import { readMonitoringProjection } from "../../src/dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../../src/dispatched-work-monitoring/pending-item";
import { upsertPairedPeerKanbanInstance } from "../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../../src/peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	readPersistentKanbanInstanceIdentityIfAlreadyCreated,
} from "../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { createAgentRaisedPendingUserDecisionAnswerDelivery } from "../../src/server/agent-raised-pending-user-decision-answer-delivery";
import { buildAgentRaisedPendingUserDecisionAnswerMessage } from "../../src/server/agent-raised-pending-user-decision-answer-message";
import {
	readAgentRaisedPendingUserDecisions,
	recordAgentRaisedPendingUserDecision,
} from "../../src/state/agent-raised-pending-user-decision-store";
import { getWorkspaceDirectoryPath, saveWorkspaceState } from "../../src/state/workspace-state";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../src/trpc/app-router";
import { createRecordsStorage, ensureRecordsRoot, recordsPaths } from "../../src/user-intent-records/records-storage";
import {
	appendUtterances,
	buildUtteranceId,
	retractUtterance,
	sha256Hex,
	type UtteranceRecord,
} from "../../src/user-intent-records/utterance-index";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import { browser } from "./cockpit-browser-fixture";
import { type RegisterIsolatedWorkspace, withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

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
			{
				...p,
				detectedAt: 217,
				occurrenceCount: 2,
				lastOccurrenceKey: "two",
				facts: { variant: "proven_not_written" },
			},
			"home",
			222,
		);
		expect(b.itemId).toBe(a.itemId);
		expect(b).toMatchObject({ firstDetectedAt: 101, detectedAt: 217, observedAt: 222 });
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

async function setupQuestion(register: RegisterIsolatedWorkspace, grouped = false) {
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
		orderedQuestions: grouped
			? [
					{
						decisionQuestionId: "paper",
						headerMarkdown: null,
						questionMarkdown: "用哪种纸？",
						selectionMode: "single",
						allowsFreeformAnswer: false,
						options: [
							{ optionId: "matte", label: "哑光" },
							{ optionId: "gloss", label: "亮光" },
						],
					},
					{
						decisionQuestionId: "proof",
						headerMarkdown: null,
						questionMarkdown: "保留哪些样品？",
						selectionMode: "multiple",
						allowsFreeformAnswer: true,
						options: [{ optionId: "cover", label: "封面" }],
					},
				]
			: undefined,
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
			}).answerPendingUserDecision({ ...parseAnswerAgentRaisedPendingUserDecisionRequest(body), workspaceId: id }),
	);
	return { workspaceId, service, countDeliveries: () => deliveries };
}
describe.sequential("驾驶舱处理与本人证据", () => {
	it("完成通知抛错、拒绝或迟迟未完成，都不改变本人回执、查询结果和原始错误", async () =>
		withIsolatedWorkspaceHome(async () => {
			const item = monitoringItem(notice(), "home", 111);
			item.capabilities = ["comment"];
			const fail = () => {
				throw new Error("通知失败");
			};
			const notify = vi.fn<() => void | Promise<void>>(fail);
			const service = createCockpitService(async () => ({ items: [item], sources: [] }), undefined, {}, notify);
			const action = {
				itemId: item.itemId,
				occurrenceId: item.occurrenceId,
				expectedRevision: item.revision,
				expectedHandlingVersion: item.handlingVersion,
				channel: "conversation" as const,
				kind: "comment" as const,
				requestId: randomUUID(),
				text: "请核对插图",
			};
			try {
				const receipt = await service.handleItem(action, "browser");
				expect(receipt.requestId).toBe(action.requestId);
				const target = { itemId: item.itemId, requestId: action.requestId };
				notify.mockRejectedValueOnce(new Error("异步通知失败"));
				expect(await service.getHandlingResult(target)).toEqual(receipt);
				const order: string[] = [];
				notify.mockImplementationOnce(
					() =>
						new Promise<void>((resolve) => {
							setImmediate(() => {
								order.push("通知完成");
								resolve();
							});
						}),
				);
				const list = await service.listRecentHandlingRequests();
				order.push("查询返回");
				expect(list).toContainEqual(receipt);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(order).toEqual(["查询返回", "通知完成"]);
				await expect(service.handleItem({ ...action, text: "同号异文" }, "browser")).rejects.toMatchObject({
					code: "CONFLICT",
				});
				expect(notify).toHaveBeenCalledTimes(4);
			} finally {
				service.dispose();
			}
		}));
	it("拒绝非本人、带项目头的访问与批量操作", async () => {
		const service = createCockpitService(async () => ({ items: [], sources: [] }));
		const { context, client } = browser(service);
		await expect(client.listItems({})).resolves.toMatchObject({ protocol: 1, rows: [] });
		for (const patch of [
			{ requestedWorkspaceId: "book" },
			{ hasVerifiedBrowserUiSessionCookie: false },
			{ authenticatedViaInternalCliTokenOnly: true },
			{
				kanbanRequestOriginActorEvidence: {
					...context.kanbanRequestOriginActorEvidence,
					decodedCliActorClaimsRequestHeader: {
						cliActorClaimsRequestHeaderStatus: "present" as const,
						claims: {
							claimedEnvironmentVariableValuesByName: { KANBAN_TASK_ID: "fixture" },
							invokingProcessWorkingDirectory: null,
							invokingKanbanCliCodeVersion: "test",
						},
					},
				},
			} satisfies Partial<RuntimeTrpcContext>,
			{ webUiPageLoadRequestOriginNonceBrowserSessionBound: false },
		]) {
			const caller = runtimeAppRouter.createCaller({ ...context, ...patch }).cockpit;
			await expect(caller.listItems({})).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				caller.forward({
					owner: "aaaaaaaaaaaa",
					request: { name: "conversationSend", input: { inputId: randomUUID(), text: "测试" } },
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(caller.setDevice({ owner: "aaaaaaaaaaaa", disabled: true })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				caller.forward({ owner: "aaaaaaaaaaaa", request: { name: "listItems", input: {} } }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(cockpitHandleSchema.safeParse([{ kind: "answer" }]).success).toBe(false);
		await expect(client.serve({ name: "listItems", input: {} })).rejects.toMatchObject({ code: "FORBIDDEN" });
		service.dispose();
	});
	it("不同浏览器按台停用，设置共享且不覆盖，停用后不访问清单或长等待", async () =>
		withIsolatedWorkspaceHome(async () => {
			const service = createCockpitService(async () => ({ items: [], sources: [] }));
			const { context } = browser(service);
			const client = (session: string) =>
				runtimeAppRouter.createCaller({
					...context,
					cockpitSessionId: session,
					onCockpitSourceChange: service.invalidate,
				}).cockpit;
			const a = client("desk"),
				b = client("phone");
			const ids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
			try {
				for (const id of ids)
					await upsertPairedPeerKanbanInstance({
						persistentKanbanInstanceId: id,
						displayName: id,
						grantId: id,
						ingressBaseUrl: "http://127.0.0.1:1",
						accessToken: randomUUID(),
						addedAtEpochMs: 1,
					});
				expect((await a.devices()).peers.map((p) => p.disabled)).toEqual([false, false]);
				await expect(a.setDevice({ owner: "unregistered", disabled: true })).rejects.toMatchObject({
					code: "NOT_FOUND",
				});
				const { generation } = await a.listItems({});
				const waiting = a.waitForSources({ revision: 0, sources: [{ owner: "", generation }] });
				await Promise.all([
					a.setDevice({ owner: "aaaaaaaaaaaa", disabled: true }),
					b.setDevice({ owner: "bbbbbbbbbbbb", disabled: true }),
				]);
				expect(await waiting).toMatchObject({ kind: "devices" });
				expect(await b.devices()).toMatchObject({ revision: 2, peers: [{ disabled: true }, { disabled: true }] });
				expect(
					await a.forward({ owner: "aaaaaaaaaaaa", request: { name: "getInboxBadgeSummary", input: null } }),
				).toEqual({ status: "disabled" });
				expect(await b.waitForSources({ revision: 2, sources: [{ owner: "bbbbbbbbbbbb", generation }] })).toEqual({
					kind: "error",
					owner: "bbbbbbbbbbbb",
					reason: "disabled",
				});
				expect(await b.setDevice({ owner: "bbbbbbbbbbbb", disabled: true })).toMatchObject({ revision: 2 });
				await upsertPairedPeerKanbanInstance({
					persistentKanbanInstanceId: "aaaaaaaaaaaa",
					displayName: "展厅",
					grantId: "updated",
					ingressBaseUrl: "http://127.0.0.1:1",
					accessToken: randomUUID(),
					addedAtEpochMs: 2,
				});
				expect((await a.devices()).peers.find((p) => p.id === "aaaaaaaaaaaa")?.disabled).toBe(false);
				await a.setDevice({ owner: "aaaaaaaaaaaa", disabled: true });
				await b.setDevice({ owner: "aaaaaaaaaaaa", disabled: false });
				expect((await a.devices()).peers.find((p) => p.id === "bbbbbbbbbbbb")?.disabled).toBe(true);
				const { revision } = await a.devices();
				vi.spyOn(service, "waitForChange").mockRejectedValueOnce(new Error("临时不可读"));
				expect(await a.waitForSources({ revision, sources: [{ owner: "", generation }] })).toEqual({
					kind: "error",
					owner: "",
					reason: "offline",
				});
			} finally {
				service.dispose();
			}
		}));
	it("所属端独立拒绝缺少本人证明、来源不符、降权和项目转发", async () =>
		withIsolatedWorkspaceHome(async () => {
			const service = createCockpitService(async () => ({ items: [], sources: [] }));
			const { context } = browser(service);
			const peer = {
				grantId: "test",
				permissionLevel: "act_as_user",
				accessorDisplayName: "展厅",
				accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			} as const;
			const origin = {
				originPersistentKanbanInstanceId: peer.accessorPersistentKanbanInstanceId,
				originKanbanInstanceDisplayName: "展厅",
				peerKanbanInstanceAccessGrantId: peer.grantId,
				actorAsResolvedByOriginKanbanInstance: {
					kanbanActorKind:
						"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
				},
			};
			const evidence = { ...context.kanbanRequestOriginActorEvidence, peerKanbanInstanceRequestOrigin: origin };
			const base = {
				...context,
				peerKanbanInstanceAccessorPrincipal: peer,
				peerCockpitBrowserSession: "a".repeat(64),
				kanbanRequestOriginActorEvidence: evidence,
			};
			await expect(
				runtimeAppRouter.createCaller(base).cockpit.setDevice({ owner: "aaaaaaaaaaaa", disabled: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			const list = vi.spyOn(service, "listItems");
			try {
				const patches: Partial<RuntimeTrpcContext>[] = [
					{ peerCockpitBrowserSession: undefined },
					{ peerCockpitBrowserSession: "invalid" },
					{ requestedWorkspaceId: "books" },
					{ peerKanbanInstanceAccessorPrincipal: { ...peer, permissionLevel: "operate" } },
					{ kanbanRequestOriginActorEvidence: context.kanbanRequestOriginActorEvidence },
					...[
						{ originPersistentKanbanInstanceId: "other" },
						{ peerKanbanInstanceAccessGrantId: "other" },
						{ actorAsResolvedByOriginKanbanInstance: { kanbanActorKind: "kanban_board_card_work_unit" } },
					].map((p) => ({
						kanbanRequestOriginActorEvidence: {
							...evidence,
							peerKanbanInstanceRequestOrigin: { ...origin, ...p },
						},
					})),
				];
				for (const patch of patches) {
					const caller = runtimeAppRouter.createCaller({ ...base, ...patch }).cockpit;
					await expect(
						caller.serve({ name: "conversationSend", input: { inputId: randomUUID(), text: "测试" } }),
					).rejects.toMatchObject({ code: "FORBIDDEN" });
					await expect(caller.serve({ name: "listItems", input: {} })).rejects.toMatchObject({
						code: "FORBIDDEN",
					});
				}
				expect(list).not.toHaveBeenCalled();
				const valid = runtimeAppRouter.createCaller(base).cockpit;
				await expect(
					valid.serve({
						name: "handleItem",
						input: {
							channel: "conversation",
							requestId: randomUUID(),
							kind: "resume",
							itemId: "sample",
							occurrenceId: "one",
							expectedHandlingVersion: "v1",
							expectedRevision: "r1",
						},
					}),
				).rejects.toMatchObject({ code: "BAD_REQUEST" });
				// 来访写入与直连浏览器一样，在事项已失效时不得把请求交给真实的写入口。
				const write = vi.spyOn(service, "saveDraft");
				const checked = runtimeAppRouter.createCaller({ ...base, targetsNativeChat: async () => true }).cockpit;
				await expect(
					checked.serve({
						name: "saveDraft",
						input: { itemId: "missing", orderedQuestionAnswers: [], answerDraftEditVersion: 1 },
					}),
				).rejects.toMatchObject({ code: "CONFLICT" });
				expect(write).not.toHaveBeenCalled();
				// 请求期间 grant 已不存在，不能返回结果。
				await expect(valid.serve({ name: "listItems", input: {} })).rejects.toMatchObject({ code: "FORBIDDEN" });
				expect(list).toHaveBeenCalledOnce();
			} finally {
				service.dispose();
			}
		}));
	it("两端并发评论和留中、到期、刷新、重试与原生整组提交共用同一份证据", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, service, countDeliveries } = await setupQuestion(register);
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
				expect(due.pendingReturn).toEqual({ at: hold.revisitAt, reason: "due" });
				expect(held?.pendingReturn).toBeUndefined();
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
							missingInstanceId: true,
							requestId: abandoned,
							kind: "answer",
							deliveryOutcome: "pending",
						},
					},
					workspaceId,
				);
				await recoverHandlingRecords();
				expect(getRequest(abandoned)?.evidence.receipt.result).toBe("cancelled");
				expect(getRequest(abandoned)?.evidence.receipt.missingInstanceId).toBeUndefined();
				const recovered = (await client.listRecentHandlingRequests()).find((r) => r.requestId === abandoned);
				expect(recovered?.result).toBe("cancelled");
				expect(recovered?.missingInstanceId).toBeUndefined();
				expect(readCockpitEvidenceByRecordId(abandonedRecord)).toBeNull();
				await expect(client.handleItem({ ...hold, requestId: randomUUID() })).rejects.toThrow();
				if (!held) throw new Error();
				const resumed = await client.handleItem({
					...target,
					kind: "resume",
					requestId: randomUUID(),
					expectedHandlingVersion: held.handlingVersion,
				});
				const returned = (await client.listItems({ section: "pending" })).rows.find(
					(r) => r.itemId === item.itemId,
				);
				expect(returned?.pendingReturn).toEqual({ at: resumed.recordedAt, reason: "resume" });
				expect(returned?.askedAt).toBe(item.askedAt);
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
				expect(countDeliveries()).toBe(1);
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

describe.sequential("本人操作的所属实例", () => {
	it("整组答卷校验失败与留中、改期、恢复均不创建身份", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { service, countDeliveries } = await setupQuestion(register, true);
			try {
				const { client } = browser(service);
				const [row] = (await client.listItems({})).rows;
				if (!row) throw new Error("未取得合成提问");
				const item = await client.getItem({ itemId: row.itemId });
				if (!item?.questionId) throw new Error("无问题");
				const target = {
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					questionId: item.questionId,
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
					channel: "cockpit" as const,
				};
				const paper = { decisionQuestionId: "paper", selectedOptionIds: ["matte"], freeformText: null };
				const proof = { decisionQuestionId: "proof", selectedOptionIds: ["cover"], freeformText: null };
				for (const answers of [
					[paper],
					[paper, { ...proof, selectedOptionIds: [], freeformText: " " }],
					[{ ...paper, freeformText: "别的纸" }, proof],
					[{ ...paper, selectedOptionIds: ["matte", "gloss"] }, proof],
					[paper, { ...proof, selectedOptionIds: ["cover", "cover"] }],
				]) {
					await expect(
						client.handleItem({
							...target,
							kind: "answer",
							requestId: randomUUID(),
							orderedQuestionAnswers: answers,
						}),
					).rejects.toMatchObject({ code: "CONFLICT" });
				}
				expect(countDeliveries()).toBe(0);
				expect(await readPersistentKanbanInstanceIdentityIfAlreadyCreated()).toBeNull();
				for (const kind of ["hold", "reschedule", "resume"] as const) {
					const submission = { ...target, requestId: randomUUID() };
					const revisitAt = Date.now() + (kind === "reschedule" ? 7200000 : 3600000);
					const receipt = await client.handleItem(
						kind === "resume" ? { ...submission, kind } : { ...submission, kind, revisitAt, timeZone: "UTC" },
					);
					expect(receipt.missingInstanceId).toBeUndefined();
					expect(readCockpitEvidenceByRecordId(receipt.recordId)?.actor.instanceId).toBeNull();
					if (kind === "reschedule") {
						const history = readHandlingRecords();
						expect(applyHandling({ ...item }, history, revisitAt - 1).section).toBe("held");
						expect(applyHandling({ ...item }, history, revisitAt).pendingReturn).toEqual({
							at: revisitAt,
							reason: "due",
						});
						expect(
							applyHandling({ ...item, occurrenceId: "next" }, history, revisitAt).pendingReturn,
						).toBeUndefined();
						expect(
							applyHandling({ ...item, revision: "other" }, history, revisitAt).pendingReturn,
						).toBeUndefined();
					}
					target.expectedHandlingVersion = receipt.handlingVersion;
				}
				expect(await readPersistentKanbanInstanceIdentityIfAlreadyCreated()).toBeNull();
			} finally {
				service.dispose();
			}
		}));

	it.each(["首次作答", "已有身份", "身份损坏"])("%s，以受理时的正式身份为准，重读和重试不改变归属", async (scenario) =>
		withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, service, countDeliveries } = await setupQuestion(register);
			const { client } = browser(service);
			try {
				expect(await readPersistentKanbanInstanceIdentityIfAlreadyCreated()).toBeNull();
				const initial = await client.listItems({});
				const row = initial.rows[0];
				if (!row) throw new Error("缺少合成提问");
				const item = await client.getItem({ itemId: row.itemId });
				if (!item?.questionId) throw new Error("缺少问题");
				expect(item.sourceRef.instanceId).toBeNull();
				expect(await readPersistentKanbanInstanceIdentityIfAlreadyCreated()).toBeNull();
				const directory = getPeerKanbanInstanceAccessStorageDirectoryPath();
				const file = join(directory, "persistent-kanban-instance-identity.json");
				const existing = scenario === "首次作答" ? null : await readOrCreatePersistentKanbanInstanceIdentity();
				const invalid = scenario === "身份损坏";
				if (invalid) {
					await mkdir(directory, { recursive: true });
					await writeFile(file, "{");
				}
				const request: CockpitAction = {
					kind: "answer",
					requestId: randomUUID(),
					channel: "cockpit",
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
					questionId: item.questionId,
					orderedQuestionAnswers: [
						{ decisionQuestionId: "question-0", selectedOptionIds: ["matte"], freeformText: null },
					],
				};
				if (scenario === "首次作答") {
					await expect(
						client.handleItem({
							...request,
							requestId: randomUUID(),
							orderedQuestionAnswers: [
								{ decisionQuestionId: "question-0", selectedOptionIds: ["unknown"], freeformText: null },
							],
						}),
					).rejects.toThrow();
					await expect(
						client.handleItem({
							requestId: randomUUID(),
							kind: "comment",
							channel: "cockpit",
							itemId: item.itemId,
							occurrenceId: item.occurrenceId,
							expectedRevision: item.revision,
							questionId: item.questionId,
							text: " ",
						}),
					).rejects.toThrow();
					expect(await readPersistentKanbanInstanceIdentityIfAlreadyCreated()).toBeNull();
				}
				const receipt = await client.handleItem(request);
				expect(receipt.result).toBe("recorded");
				expect(receipt.missingInstanceId).toBe(invalid ? true : undefined);
				const original = readCockpitEvidenceByRecordId(receipt.recordId);
				// 旧记录同样没有静态标记，回执按原始证据派生。
				expect(original?.receipt.missingInstanceId).toBeUndefined();
				if (invalid) {
					expect(await readFile(file, "utf8")).toBe("{");
					expect(original?.actor.instanceId).toBeNull();
					const input: CockpitAction = {
						kind: "comment",
						requestId: randomUUID(),
						channel: "cockpit",
						itemId: item.itemId,
						occurrenceId: item.occurrenceId,
						expectedRevision: item.revision,
						questionId: item.questionId,
						text: "核对纸样",
					};
					const comment = await client.handleItem(input);
					expect(comment.missingInstanceId).toBe(true);
					expect(readCockpitEvidenceByRecordId(comment.recordId)?.actor.instanceId).toBeNull();
					// 恢复同一份真实身份之后，只能用于以后的提交。
					await writeFile(file, JSON.stringify({ schemaVersion: 1, identity: existing }));
					const next = await client.handleItem({ ...input, requestId: randomUUID(), text: "恢复后核对纸样" });
					expect(next.missingInstanceId).toBeUndefined();
					expect(readCockpitEvidenceByRecordId(next.recordId)?.actor.instanceId).toBe(
						existing?.persistentKanbanInstanceId,
					);
					expect(readCockpitEvidenceByRecordId(comment.recordId)?.actor.instanceId).toBeNull();
					expect(await client.handleItem(input)).toEqual(comment);
				}
				const actual = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
				expect(actual?.persistentKanbanInstanceId).toBeTruthy();
				if (existing) expect(actual).toEqual(existing);
				if (!invalid) expect(original?.actor.instanceId).toBe(actual?.persistentKanbanInstanceId);
				expect(await client.handleItem(request)).toEqual(receipt);
				const [saved] = await readAgentRaisedPendingUserDecisions(workspaceId);
				expect(saved?.cockpitAnswer?.actor.instanceId).toBe(original?.actor.instanceId);
				if (invalid) {
					if (!saved?.answer || !original) throw new Error("缺少合成回答");
					const replaced = nativeItem(
						{ ...saved, answer: { ...saved.answer, answerSource: "agent_terminal" } },
						actual?.persistentKanbanInstanceId ?? null,
						Date.now(),
					);
					expect(replaced.handling).toBe("已由终端确答取代，原提交不能作为原话证据");
					expect(replaced.missingInstanceId).toBeUndefined();
					expect(
						displayReceipt({ ...original.receipt, result: "superseded" }, original.actor.instanceId)
							.missingInstanceId,
					).toBe(true);
				}
				expect(readCockpitEvidenceByRecordId(receipt.recordId)).toEqual(original);
				expect(countDeliveries()).toBe(1);
				const reopened = createCockpitService(() => collectItems(() => []));
				try {
					const after = await reopened.getItem({ itemId: item.itemId });
					expect(after?.missingInstanceId).toBe(invalid ? true : undefined);
					expect(after?.section).toBe("handled");
					if (invalid) expect(after?.comments[0]?.missingInstanceId).toBe(true);
					expect(
						(await reopened.listRecentHandlingRequests()).find((r) => r.recordId === receipt.recordId)
							?.missingInstanceId,
					).toBe(invalid ? true : undefined);
					expect((await reopened.getHandlingResult(request))?.missingInstanceId).toBe(invalid ? true : undefined);
				} finally {
					reopened.dispose();
				}
			} finally {
				service.dispose();
			}
		}),
	);
});

async function boundQuestion(
	register: RegisterIsolatedWorkspace,
	enqueue?: ReplyEnqueue,
	purpose: "preference" | "authorization" = "preference",
) {
	const { workspaceId, path } = await register("gallery");
	const scope = { workspaceId, workspacePath: path };
	const taskId = "album",
		nativeSessionId = randomUUID();
	const card = {
		id: taskId,
		title: "展厅样书",
		createdAt: 10,
		updatedAt: 100,
		prompt: "试印",
		baseRef: "main",
		startInPlanMode: false,
		agentId: "codex" as const,
	};
	const live = runtimeTaskSessionSummarySchema.parse({
		taskId,
		agentId: "codex",
		sessionTransport: "pty_terminal",
		workspacePath: path,
		pid: 1,
		startedAt: 11,
		updatedAt: 100,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId,
			transcriptPath: null,
			observedAt: 99,
		},
	});
	await saveWorkspaceState(path, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
		board: {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "Processing", cards: [card] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
		},
		sessions: { [taskId]: live },
	});
	const actor = {
		resolvedKanbanActor: {
			kanbanActorKind: "kanban_board_card_work_unit",
			actingKanbanBoardCardWorkUnit: {
				workUnitType: "kanban_board_card",
				workspaceId,
				taskId,
				taskIncarnationCreatedAtEpochMs: 10,
			},
		},
		actorNativeConversationSessionIdentity: {
			conversationSessionHostKanbanAgentId: "codex",
			nativeConversationSessionId: nativeSessionId,
		},
		actorKanbanTaskConversationSessionId: taskId,
		actorRepositoryIdentityAtEventTime: null,
		invokingKanbanCliCodeVersion: null,
	} as const;
	const file = taskAskFileSchema.parse({
		requestId: "paper",
		question: "图录内页选哪种纸？",
		purpose,
		options: [
			{ optionId: "a", label: "哑光" },
			{ optionId: "b", label: "亮光" },
		],
		recommendation: { optionId: "a", reason: "展厅反光少" },
		dimensions: [
			{
				name: "阅读体验",
				options: [
					{ optionId: "a", pro: "柔和", con: "色彩较淡" },
					{ optionId: "b", pro: "鲜艳", con: "易反光" },
				],
			},
		],
	});
	const initial = await taskQuestion(scope, actor, { ask: file });
	const service = createCockpitService(() => collectItems(() => [live]), undefined, {}, undefined, enqueue);
	const { client } = browser(service);
	const item = await client.getItem({ itemId: initial.itemId });
	if (!item?.questionId) throw new Error("应当有已登记的提问");
	const target = {
		itemId: item.itemId,
		occurrenceId: item.occurrenceId,
		revision: item.revision,
		questionId: item.questionId,
	};
	const body = {
		...target,
		channel: "cockpit" as const,
		expectedRevision: item.revision,
		expectedHandlingVersion: item.handlingVersion,
		requestId: randomUUID(),
	};
	const { revision: _, ...action } = body;
	return { live, scope, actor, client, service, item, file, initial, target, action };
}

describe.sequential("驾驶舱提问与反馈", () => {
	it.each(["preference", "authorization"] as const)("%s 凭聊天原话撤下不构成授权", async (purpose) =>
		withIsolatedWorkspaceHome(async (register) => {
			const root = join(homedir(), "intent");
			vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", root);
			const storage = createRecordsStorage(root);
			const enqueue = vi.fn<ReplyEnqueue>(async () => true);
			const { file, scope, actor, item, service, client, target, action } = await boundQuestion(
				register,
				enqueue,
				purpose,
			);
			try {
				await ensureRecordsRoot(storage);
				const protectedQuestion = await taskQuestion(scope, actor, { ask: { ...file, requestId: "draft" } });
				service.invalidate();
				const filling = await client.getItem({ itemId: protectedQuestion.itemId });
				if (!filling?.questionId) throw new Error("缺少填写中的题");
				const text = "用哑光纸打样";
				const task = {
					workspaceId: scope.workspaceId,
					taskId: "album",
					taskCreatedAt: 10,
					conversationSessionId: "album",
				};
				// 把原话放在两次提问之后，不依赖文件读写刚好跨过一毫秒。
				vi.useFakeTimers({ toFake: ["Date"], now: Math.max(item.askedAt ?? 0, filling.askedAt ?? 0) + 1 });
				const now = new Date().toISOString();
				function message(edit: Partial<UtteranceRecord>): UtteranceRecord {
					const key = {
						agent: "codex",
						nativeSessionId: actor.actorNativeConversationSessionIdentity.nativeConversationSessionId,
						messageId: randomUUID(),
						...edit,
					};
					return {
						v: 1,
						recordType: "utterance",
						device: "studio",
						kind: "typed",
						channel: "terminal",
						text,
						textSha256: sha256Hex(text),
						utteredAt: now,
						spans: [],
						question: null,
						kanbanTask: task,
						transcript: { path: "isolated", startLine: 1 },
						redactionPolicyVersion: "1",
						classifierVersion: 1,
						collectedAt: now,
						...key,
						utteranceId: buildUtteranceId(key),
						dedupKey: key.messageId,
					};
				}
				const original = message({ spans: [{ kind: "pasted_or_composed", start: 1, end: 4 }] });
				const invalid = [
					message({ utteredAt: null }),
					message({ utteredAt: new Date(item.askedAt ?? 0).toISOString() }),
					message({ kanbanTask: { ...task, conversationSessionId: "other" } }),
					message({ kanbanTask: { ...task, taskCreatedAt: 9 } }),
					message({ nativeSessionId: "other" }),
					message({ agent: "claude" }),
					message({ supersededBy: "later" }),
					message({ kind: "option_answer", selection: "plan_approval" }),
					message({ channel: "kanban_task_creation" }),
					message({ spans: [{ kind: "program_delivered", start: 0, end: text.length }] }),
					message({ spans: [{ kind: "pasted_or_composed", start: 0, end: text.length }] }),
				];
				await appendUtterances(storage, [...invalid, original]);
				// 旧版不认识的浏览器证据不参与同会话的聊天原话核验。
				await writeFile(recordsPaths.browserSubmissions(root), '{"v":999}\n');
				const withdraw = (utteranceId: string, requestId = file.requestId) =>
					taskQuestion(scope, actor, {
						withdraw: requestId,
						withdrawal: { reason: "answered_in_chat", utteranceId },
					});
				for (const u of invalid) await expect(withdraw(u.utteranceId)).rejects.toThrow("无法核验");
				expect(filling.capabilities).toContain("protectEdit");
				const edit = {
					itemId: filling.itemId,
					occurrenceId: filling.occurrenceId,
					revision: filling.revision,
					questionId: filling.questionId,
				};
				expect(
					await client.saveDraft({
						...edit,
						editing: true,
						answerDraftEditVersion: 0,
						orderedQuestionAnswers: [],
					}),
				).toBe(true);
				await expect(withdraw(original.utteranceId, "draft")).rejects.toThrow("正在填写");
				vi.setSystemTime(Date.now() + 61000);
				const note = { ...edit, returnNote: "请补充尺寸", answerDraftEditVersion: 1, orderedQuestionAnswers: [] };
				expect(await client.saveDraft(note)).toBe(true);
				await expect(withdraw(original.utteranceId, "draft")).rejects.toThrow("草稿");
				expect((await client.getItem(edit))?.draft?.returnNote?.text).toBe(note.returnNote);
				expect(await client.saveDraft({ ...note, returnNote: "", answerDraftEditVersion: 2 })).toBe(true);
				const answers = [{ decisionQuestionId: "draft", selectedOptionIds: [], freeformText: "等样张送到" }];
				expect(
					await client.saveDraft({ ...edit, answerDraftEditVersion: 1, orderedQuestionAnswers: answers }),
				).toBe(true);
				await expect(withdraw(original.utteranceId, "draft")).rejects.toThrow("草稿");
				expect((await client.getItem(edit))?.draft?.orderedQuestionAnswers).toEqual(answers);
				expect(item.questionPurpose).toBe(purpose);
				if (purpose === "authorization") expect(item.capabilities).not.toContain("noOpinion");
				const result = await withdraw(original.messageId);
				expect(result).toMatchObject({
					outcome: "withdrawn",
					response: null,
					withdrawal: { reason: "answered_in_chat", utteranceId: original.utteranceId },
				});
				expect(await withdraw(original.utteranceId)).toEqual(result);
				expect(await taskQuestion(scope, actor, { result: file.requestId })).toEqual(result);
				expect(await taskQuestion(scope, actor, { ask: file })).toEqual(result);
				service.invalidate();
				const handled = await client.getItem(target);
				expect(handled).toMatchObject({
					section: "handled",
					sourceStatus: "已在聊天里回答",
					handling: "提问方已撤下。这次撤下不代表你在驾驶舱做了选择，也不会生成决定或授权。",
					waitingOn: null,
					deliveryOutcome: "not_applicable",
				});
				expect(handled?.capabilities).toContain("resume");
				expect(handled?.capabilities).not.toContain("answer");
				expect(JSON.stringify(handled)).not.toContain(text);
				expect((await client.listItems({ section: "pending" })).rows.some((r) => r.itemId === item.itemId)).toBe(
					false,
				);
				expect((await client.listItems({ section: "handled" })).rows.some((r) => r.itemId === item.itemId)).toBe(
					true,
				);
				expect(await client.listRecentHandlingRequests()).toEqual([]);
				expect(enqueue).not.toHaveBeenCalled();
				await expect(readFile(recordsPaths.decisionChanges(root))).rejects.toMatchObject({ code: "ENOENT" });
				const { questionId: _, ...ref } = target;
				const evidence = { ...ref, partId: "chat-answer" };
				expect(await client.getEvidence(evidence)).toEqual({ kind: "text", text });
				expect(await client.getEvidence({ ...evidence, revision: "stale" })).toEqual({
					kind: "unavailable",
					reason: "expired",
				});
				await expect(client.handleItem({ ...action, kind: "noOpinion" })).rejects.toThrow();
				await expect(
					taskQuestion(scope, actor, { ask: { ...file, requestId: "new", supersedes: file.requestId } }),
				).rejects.toThrow();
				await retractUtterance(storage, original.utteranceId, "样本撤回");
				expect(await withdraw(original.utteranceId)).toEqual(result);
				expect(await withdraw(original.messageId)).toEqual(result);
				expect((await client.getEvidence(evidence)).kind).toBe("unavailable");
				const reopen = {
					...action,
					kind: "resume" as const,
					expectedHandlingVersion: handled?.handlingVersion ?? "",
				};
				const receipt = await client.handleItem(reopen);
				expect(receipt.seenStatus).toBe("已在聊天里回答");
				expect((await client.handleItem(reopen)).recordId).toBe(receipt.recordId);
				const restored = await client.getItem(target);
				expect(restored?.section).toBe("pending");
				expect(restored?.pendingReturn).toEqual({ at: receipt.recordedAt, reason: "reopen" });
				expect(restored?.evidence.some((e) => e.partId === "reopened")).toBe(true);
				expect((await taskQuestion(scope, actor, { result: file.requestId })).outcome).toBe("pending");
				await expect(withdraw(original.utteranceId)).rejects.toThrow("重新打开");
				await expect(
					taskQuestion(scope, actor, {
						withdraw: file.requestId,
						withdrawal: { reason: "obsolete", note: "过期" },
					}),
				).rejects.toThrow("重新打开");
				const delegate = client.handleItem({
					...action,
					kind: "noOpinion",
					requestId: randomUUID(),
					expectedHandlingVersion: receipt.handlingVersion,
				});
				if (purpose === "authorization") {
					await expect(delegate).rejects.toThrow();
					expect(enqueue).not.toHaveBeenCalled();
				} else {
					await delegate;
					expect(enqueue).toHaveBeenCalledOnce();
				}
			} finally {
				vi.useRealTimers();
				service.dispose();
				vi.unstubAllEnvs();
			}
		}),
	);
	it("失效撤下拒绝许可题、其他会话与填写中的题", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { scope, actor, service, file, client, target, live } = await boundQuestion(register);
			const withdrawal = { reason: "obsolete" as const, note: "样书不再需要" };
			const input = { withdraw: file.requestId, withdrawal };
			try {
				for (const value of [
					undefined,
					{ reason: "answered_in_chat" },
					{ reason: "obsolete", note: " " },
					{ ...withdrawal, utteranceId: "fake" },
				])
					expect(taskAskRequestSchema.safeParse({ ...input, withdrawal: value }).success).toBe(false);
				await expect(
					taskQuestion(scope, { ...actor, actorKanbanTaskConversationSessionId: "another" }, input, live),
				).rejects.toThrow();
				await taskQuestion(scope, actor, { ask: { ...file, requestId: "gate", purpose: "authorization" } });
				await expect(taskQuestion(scope, actor, { withdraw: "gate", withdrawal })).rejects.toThrow(
					"许可题只能凭本人聊天原话撤下",
				);
				await expect(taskQuestion(scope, actor, { withdraw: "native", withdrawal })).rejects.toThrow();
				const read = vi.fn(async () => ({ items: [], sources: [] }));
				const isolated = createCockpitService(read);
				try {
					await isolated.saveDraft({
						...target,
						editing: true,
						answerDraftEditVersion: 0,
						orderedQuestionAnswers: [],
					});
					expect(read).not.toHaveBeenCalled();
				} finally {
					isolated.dispose();
				}
				expect(
					await client.saveDraft({
						...target,
						editing: true,
						answerDraftEditVersion: 0,
						orderedQuestionAnswers: [],
					}),
				).toBe(true);
				await expect(taskQuestion(scope, actor, input)).rejects.toThrow("正在填写");
				const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
				try {
					expect((await taskQuestion(scope, actor, input)).outcome).toBe("withdrawn");
				} finally {
					clock.mockRestore();
				}
				const next = await taskQuestion(scope, actor, { ask: { ...file, requestId: "extra" } });
				service.invalidate();
				const extra = await client.getItem({ itemId: next.itemId });
				await expect(
					client.saveDraft({
						itemId: next.itemId,
						revision: next.revision,
						occurrenceId: extra?.occurrenceId,
						questionId: extra?.questionId ?? undefined,
						editing: true,
						returnNote: "无效",
						orderedQuestionAnswers: [],
						answerDraftEditVersion: 1,
					}),
				).rejects.toThrow();
				expect((await taskQuestion(scope, actor, { withdraw: "extra", withdrawal })).outcome).toBe("withdrawn");
				service.invalidate();
				expect((await client.getItem({ itemId: next.itemId }))?.handling).toContain(withdrawal.note);
			} finally {
				service.dispose();
			}
		}));
	it("退回标注单独保存，过期占位不影响草稿保护，清除标注不能覆盖已填答案", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { scope, actor, file, client, service, target, action } = await boundQuestion(register);
			try {
				const note = { ...target, answerDraftEditVersion: 2, returnNote: "需要尺寸", orderedQuestionAnswers: [] };
				expect(await client.saveDraft(note)).toBe(true);
				const input = { withdraw: file.requestId, withdrawal: { reason: "obsolete" as const, note: "纸张已停产" } };
				await expect(taskQuestion(scope, actor, input)).rejects.toThrow("草稿");
				const answers = [{ decisionQuestionId: file.requestId, selectedOptionIds: ["a"], freeformText: null }];
				expect(
					await client.saveDraft({ ...target, answerDraftEditVersion: 1, orderedQuestionAnswers: answers }),
				).toBe(true);
				expect((await client.getItem(target))?.draft?.returnNote?.text).toBe(note.returnNote);
				expect(await client.saveDraft({ ...note, returnNote: "", answerDraftEditVersion: 3 })).toBe(true);
				expect(await client.saveDraft(note)).toBe(false);
				expect((await client.getItem(target))?.draft?.orderedQuestionAnswers).toEqual(answers);
				await client.handleItem({ ...action, kind: "answer", orderedQuestionAnswers: answers });
				await expect(
					client.saveDraft({ ...target, editing: true, answerDraftEditVersion: 0, orderedQuestionAnswers: [] }),
				).rejects.toThrow();
				await expect(taskQuestion(scope, actor, input)).rejects.toThrow("已处理");
			} finally {
				service.dispose();
			}
		}));
	it("利弊逐维度覆盖，按实际会话登记，原号重读不能替换问题或冒认别人的题", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { file, scope, actor, item, initial, service } = await boundQuestion(register);
			try {
				expect(item.orderedQuestions[0]?.dimensions).toEqual(file.dimensions);
				expect(item.capabilities).toContain("noOpinion");
				expect(await taskQuestion(scope, actor, { ask: file })).toEqual(initial);
				await expect(taskQuestion(scope, actor, { ask: { ...file, question: "新问题" } })).rejects.toThrow();
				await expect(
					taskQuestion(
						scope,
						{ ...actor, actorKanbanTaskConversationSessionId: "other" },
						{ result: file.requestId },
					),
				).rejects.toThrow();
				expect(taskAskFileSchema.safeParse({ ...file, dimensions: [{ name: "成本", options: [] }] }).success).toBe(
					false,
				);
				expect(taskAskFileSchema.safeParse({ ...file, workspaceId: "other" }).success).toBe(false);
			} finally {
				service.dispose();
			}
		}));
	it("改问只取代同会话指定的原题，保留旧链接并拒绝旧版作答", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { scope, actor, file, client, action, initial, service, live } = await boundQuestion(register);
			try {
				const edit = { ...file, requestId: "revised", supersedes: file.requestId, question: "请按预算重新选纸" };
				const next = await taskQuestion(scope, actor, { ask: edit }, live);
				service.invalidate();
				expect((await client.listItems({ section: "pending" })).rows.map((r) => r.itemId)).toEqual([next.itemId]);
				expect((await client.getItem({ itemId: initial.itemId }))?.capabilities).not.toContain("answer");
				expect((await taskQuestion(scope, actor, { result: file.requestId })).outcome).toBe("superseded");
				await expect(client.handleItem({ ...action, kind: "noOpinion" })).rejects.toThrow();
				await expect(taskQuestion(scope, actor, { ask: { ...edit, requestId: "fork" } })).rejects.toThrow();
				await expect(
					taskQuestion(
						scope,
						actor,
						{ result: "revised" },
						{ ...live, agentNativeConversationSessionIdentity: null },
					),
				).rejects.toThrow();
				const reclaimed = runtimeTaskSessionSummarySchema.parse({
					...live,
					turnOwner: "user",
					userTurnKind: "review",
					pid: null,
					liveness: "exited",
					runtimeSessionIncarnationId: "edition",
					agentSessionRuntimeReclamationOutcome: {
						runtimeSessionIncarnationId: "edition",
						sessionTransport: "pty_terminal",
						reclamationTrigger: "response_generation_grace_period_expired",
						attemptedAt: 11,
						completedAt: 12,
						rootProcessExitConfirmed: true,
						descendantProcessesExitConfirmed: true,
						survivingDescendantPids: [],
						usedForcefulEscalation: false,
						releasedResources: ["pty"],
						failureReason: null,
						nextRetryAt: null,
					},
				});
				const owner = {
					workspaceId: scope.workspaceId,
					taskId: live.taskId,
					sessionId: live.taskId,
					taskCreatedAt: 10,
					incarnationId: null,
					nativeSessionId: actor.actorNativeConversationSessionIdentity.nativeConversationSessionId,
				};
				expect(matchesQuestionOwner(owner, reclaimed, true)).toBe(true);
				expect(matchesQuestionOwner(owner, reclaimed)).toBe(false);
				expect(
					matchesQuestionOwner(owner, { ...reclaimed, agentSessionRuntimeReclamationOutcome: null }, true),
				).toBe(false);
				const gone = await collectItems(() => []);
				expect(gone.items.find((i) => i.itemId === next.itemId)?.capabilities).not.toContain("noOpinion");
				const managed = await collectItems(
					() => [live],
					{},
					undefined,
					async () => true,
				);
				expect(managed.items.find((i) => i.itemId === next.itemId)?.section).toBe("review");
			} finally {
				service.dispose();
			}
		}));
	it("标注、回执和消息送达按同一份队列账本核对，正常待送不计异常", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { action, client, service, scope, live, file, actor } = await boundQuestion(register, async () => true);
			try {
				const r = await client.handleItem({
					...action,
					kind: "returnQuestion",
					text: "需要两种纸的克重",
					decisionQuestionId: file.requestId,
				});
				const key = `question-reply-${r.recordId}`;
				const { workspaceId } = scope;
				expect(queuedReplyOwner(workspaceId, live.taskId, live.taskId, key)?.sessionId).toBe(live.taskId);
				expect(queuedReplyOwner(workspaceId, "wrong", live.taskId, key)).toBeNull();
				expect((await client.listItems({ filter: "delivery" })).filterCounts?.delivery).toBe(0);
				const path = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId));
				const nowIso = new Date().toISOString();
				const pending = createPendingTaskMessageInjectionRecord({
					taskId: live.taskId,
					attemptId: live.taskId,
					source: "question-reply",
					idempotencyKey: key,
					promptSha256: "sample",
					nowIso,
				});
				await withTaskMessageInjectionLedgerLock(path, async () => ({
					records: [
						applyTerminalDeliveryOutcomeToRecord(pending, { status: "delivered_and_submit_confirmed", nowIso }),
					],
					result: true,
				}));
				expect((await client.listAnnotations({})).entries[0]?.deliveryOutcome).toBe("delivered");
				expect((await service.listRecentHandlingRequests())[0]?.deliveryOutcome).toBe("delivered");
				service.invalidate();
				expect((await client.getItem({ itemId: action.itemId }))?.deliveryOutcome).toBe("delivered");
				const next = await taskQuestion(
					scope,
					actor,
					{
						ask: {
							...file,
							requestId: "updated",
							supersedes: file.requestId,
							question: "每平方米两百克的纸，哪种更合适？",
						},
					},
					live,
				);
				service.invalidate();
				const old = await client.getItem({ itemId: action.itemId });
				expect(old?.sourceStatus).toBe("已被改问取代");
				expect(old?.handling).toContain("需要两种纸的克重");
				expect(old?.related?.[0]?.itemId).toBe(next.itemId);
			} finally {
				service.dispose();
			}
		}));
	it("未选择也能附评论，评论不充当答案，重读草稿和回传保持准确映射", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const enqueue = vi.fn<ReplyEnqueue>(async () => true);
			const { target, client, action, scope, actor, file, service } = await boundQuestion(register, enqueue);
			try {
				const a = {
					decisionQuestionId: file.requestId,
					selectedOptionIds: [],
					freeformText: null,
					optionComments: [{ optionId: "b", text: "留给下批" }],
				};
				const draft = { ...target, answerDraftEditVersion: 1, orderedQuestionAnswers: [a] };
				expect(await client.saveDraft(draft)).toBe(true);
				const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
				try {
					await expect(
						taskQuestion(scope, actor, { withdraw: "paper", withdrawal: { reason: "obsolete", note: "改版" } }),
					).rejects.toThrow("草稿");
				} finally {
					clock.mockRestore();
				}
				expect((await client.getItem(target))?.draft?.orderedQuestionAnswers[0]?.optionComments).toEqual(
					a.optionComments,
				);
				await expect(
					client.saveDraft({
						...draft,
						orderedQuestionAnswers: [{ ...a, optionComments: [{ optionId: "missing", text: "无效" }] }],
					}),
				).rejects.toThrow();
				await expect(
					client.handleItem({ ...action, kind: "answer", orderedQuestionAnswers: [a] }),
				).rejects.toThrow();
				const answer = {
					...action,
					kind: "answer" as const,
					orderedQuestionAnswers: [{ ...a, freeformText: "先各打样一张" }],
				};
				const receipt = await client.handleItem(answer);
				expect(receipt.deliveryOutcome).toBe("pending");
				expect(await client.handleItem(answer)).toEqual(receipt);
				expect(enqueue).toHaveBeenCalledTimes(1);
				expect(enqueue.mock.calls[0]?.[1].text).toContain("未选，亮光");
				expect((await taskQuestion(scope, actor, { result: "paper" })).response).toContain("先各打样一张");
				await expect(
					client.handleItem({ ...action, requestId: randomUUID(), kind: "noOpinion" }),
				).rejects.toThrow();
				expect((await client.getItem(target))?.section).toBe("handled");
			} finally {
				service.dispose();
			}
		}));
	it("把选择权交还与本人作答互斥，授权、无推荐和旧题不能通过改请求交还", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const enqueue = vi.fn<ReplyEnqueue>(async () => true);
			const { action, scope, actor, file, client, service } = await boundQuestion(register, enqueue);
			try {
				for (const [i, edit] of [
					{ purpose: "authorization" as const },
					{ question: "是否删除旧文件？" },
					{ question: "可以对外发布吗？" },
					{ recommendation: undefined },
				].entries()) {
					const r = await taskQuestion(scope, actor, { ask: { ...file, ...edit, requestId: `reserved-${i}` } });
					service.invalidate();
					const restricted = await client.getItem({ itemId: r.itemId });
					if (!restricted?.questionId) throw new Error("应当有受限问题");
					expect(restricted.capabilities).not.toContain("noOpinion");
					await expect(
						client.handleItem({
							...action,
							itemId: r.itemId,
							questionId: restricted.questionId,
							occurrenceId: restricted.occurrenceId,
							expectedRevision: r.revision,
							expectedHandlingVersion: restricted.handlingVersion,
							kind: "noOpinion",
						}),
					).rejects.toThrow();
				}
				const win = await client.handleItem({ ...action, kind: "noOpinion" });
				await expect(
					taskQuestion(scope, actor, { withdraw: "paper", withdrawal: { reason: "obsolete", note: "改版" } }),
				).rejects.toThrow("已处理");
				const result = await taskQuestion(scope, actor, { result: "paper" });
				expect(result.outcome).toBe("noOpinion");
				expect(result.response).toContain("不构成用户决定或授权");
				expect(result.response).toContain("哑光");
				expect(readCockpitEvidenceByRecordId(win.recordId)?.answers).toEqual([]);
				expect(enqueue).toHaveBeenCalledOnce();
			} finally {
				service.dispose();
			}
		}));
	it("原生提问会话结束仍能退回，独立账本可查询，降级未送达，不能冒充原答案", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, service } = await setupQuestion(register);
			service.dispose();
			const ended = createCockpitService(() => collectItems(() => []));
			const { client } = browser(ended);
			try {
				const q = (await client.listItems({ section: "review" })).rows.find((r) => r.source === "native");
				if (!q) throw new Error("缺少原生题");
				const item = await client.getItem({ itemId: q.itemId });
				if (!item?.questionId) throw new Error("缺少题号");
				const input = {
					itemId: q.itemId,
					occurrenceId: q.occurrenceId,
					expectedRevision: q.revision,
					expectedHandlingVersion: q.handlingVersion,
					requestId: randomUUID(),
					questionId: item.questionId,
					decisionQuestionId: "question-0",
					kind: "returnQuestion" as const,
					text: "请补充两种纸张的价格依据",
					channel: "cockpit" as const,
				};
				const receipt = await client.handleItem(input);
				expect(receipt.deliveryOutcome).toBe("not_delivered");
				expect(await client.handleItem(input)).toEqual(receipt);
				const records = await readAgentRaisedPendingUserDecisions(workspaceId);
				expect(records[0]?.answer).toBeNull();
				expect(records[0]?.status).toBe("dismissed");
				const owner = records[0]?.cockpitAnswer?.returnTo;
				if (!owner) throw new Error("未保留提问方");
				const live = {
					agentId: "claude",
					taskId: "book",
					turnOwner: "user",
					liveness: "live",
					userTurnKind: "question",
					runtimeSessionIncarnationId: "original",
				} as RuntimeTaskSessionSummary;
				// 读屏比 hook 快，不能假设回调同步改变会话摘要。
				const dismiss = vi.fn(async () => true);
				expect(
					await prepareNativeReturn(
						owner,
						receipt.recordId,
						() => ({ ...live, runtimeSessionIncarnationId: "other" }),
						dismiss,
					),
				).toBe(false);
				expect(dismiss).not.toHaveBeenCalled();
				expect(await prepareNativeReturn(owner, receipt.recordId, () => live, dismiss)).toBe(true);
				expect(dismiss).toHaveBeenCalledOnce();
				expect(readCockpitEvidenceByRecordId(receipt.recordId)?.answers).toEqual([]);
				expect((await client.listAnnotations({ workspaceId, sessionId: "book" })).entries).toMatchObject([
					{ recordId: receipt.recordId, text: input.text, question: "用哪种纸？" },
				]);
				expect((await client.listAnnotations({ workspaceId: "other" })).entries).toEqual([]);
				expect((await client.getItem({ itemId: q.itemId }))?.section).toBe("handled");
			} finally {
				ended.dispose();
			}
		}));
	it("原生自由答和未选项评论经过持久化及投递正文，选项外的答案保留", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, service } = await setupQuestion(register, true);
			const { client } = browser(service);
			try {
				const row = (await client.listItems({ section: "pending" })).rows[0];
				if (!row) throw new Error("缺原题");
				const item = await client.getItem({ itemId: row.itemId });
				if (!item?.questionId) throw new Error("缺题号");
				const answers = item.orderedQuestions.map((q, i) => ({
					decisionQuestionId: q.decisionQuestionId,
					selectedOptionIds: i ? [] : [q.options[0]?.optionId ?? ""],
					freeformText: i ? "用透明纸做隔页" : null,
					optionComments: i ? [{ optionId: "cover", text: "封面仍保留一张" }] : undefined,
				}));
				const target = { itemId: row.itemId, occurrenceId: row.occurrenceId, questionId: item.questionId };
				expect(
					await client.saveDraft({
						...target,
						revision: item.revision,
						answerDraftEditVersion: 10,
						orderedQuestionAnswers: answers,
					}),
				).toBe(true);
				await client.handleItem({
					itemId: row.itemId,
					occurrenceId: row.occurrenceId,
					questionId: item.questionId,
					requestId: randomUUID(),
					expectedRevision: row.revision,
					expectedHandlingVersion: row.handlingVersion,
					channel: "conversation",
					kind: "answer",
					orderedQuestionAnswers: answers,
				});
				const record = (await readAgentRaisedPendingUserDecisions(workspaceId))[0];
				if (!record?.answer) throw new Error("未落账");
				const message = buildAgentRaisedPendingUserDecisionAnswerMessage(record, record.answer);
				expect(message).toContain("用透明纸做隔页");
				expect(message).toContain("未选，封面");
				expect(message).toContain("封面仍保留一张");
			} finally {
				service.dispose();
			}
		}));
	it("送达与监控交回使用独立入口，计数先于分页", async () => {
		const make = (id: string, variant: "delivery_unconfirmed" | "execution_result_not_submitted") =>
			monitoringItem({ ...notice(), id, facts: { variant } }, "home", 120);
		const items = [
			make("back", "execution_result_not_submitted"),
			...Array.from({ length: 51 }, (_, i) => make(`msg-${i}`, "delivery_unconfirmed")),
		];
		const service = createCockpitService(async () => ({ items, sources: [] }));
		try {
			const first = await service.listItems({ filter: "delivery" });
			expect(first.rows).toHaveLength(50);
			expect(first.filterCounts).toEqual({ delivery: 51, handback: 1 });
			expect((await service.listItems({ filter: "handback" })).rows[0]?.monitorHandback).toBe(true);
		} finally {
			service.dispose();
		}
	});
});
