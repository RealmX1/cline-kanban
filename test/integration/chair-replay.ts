import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rename } from "node:fs/promises";
import { createServer, get } from "node:http";
import { expect, vi } from "vitest";
import { type LocalAuthority, LocalControl, type Reading } from "../../src/chair/local";
import type { ChairReceipt, ChairRequest } from "../../src/chair/protocol";
import { previewStorage } from "../../src/chief-of-staff/board-port";
import { createPreviewHandler } from "../../src/chief-of-staff/browser";
import { ConversationService } from "../../src/chief-of-staff/conversation";
import { delegate, withDelegation } from "../../src/chief-of-staff/delegation";
import { buildMergedQueuedTaskPromptDeliveryText } from "../../src/core/queued-task-prompt-delivery-merge";
import {
	createDispatchedWorkMonitoringStore,
	readMonitoringProjection,
} from "../../src/dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../../src/dispatched-work-monitoring/pending-item";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../../src/state/queued-task-prompt-delivery-store";
import {
	loadDecisionLedger,
	parseDecisionReference,
	reviseDecision,
	withdrawDecision,
} from "../../src/user-intent-records/decision-ledger";
import { type RecordsStorage, recordsPaths } from "../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	loadTaskDecisionDependencies,
} from "../../src/user-intent-records/task-decision-dependencies";
import { writeGateMode } from "../../src/user-intent-records/tool-call-gate";
import { loadUtteranceIndex, sha256Hex } from "../../src/user-intent-records/utterance-index";

const initial = "附件列出部门和工号。";
const change = "附件只列工号。";
const incidental = "顺便改一下，附件只列部门。";
const withdraw = "取消附件字段要求。";
function classify(text: string): Reading {
	if (text === initial) return { kind: "issue", quote: text };
	if (text === change || text === incidental) return { kind: "revise", quote: text.split("，").at(-1) ?? text };
	if (text === withdraw) return { kind: "withdraw", quote: text };
	if (text.includes("那个")) return { kind: "clarify" };
	return { kind: "unrelated" };
}

async function page(origin: string) {
	const session = await new Promise<{ cookie: string; nonce: string }>((resolve, reject) => {
		get(
			origin,
			{
				headers: {
					"sec-fetch-site": "none",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
					"user-agent": "Mozilla/5.0",
				},
			},
			(res) => {
				let text = "";
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => resolve({ cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "", nonce: text }));
			},
		).on("error", reject);
	});
	return async (text: string) => {
		const inputId = randomUUID();
		const response = await fetch(`${origin}/api`, {
			method: "POST",
			headers: {
				cookie: session.cookie,
				origin,
				"x-page-nonce": session.nonce,
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				action: "send",
				input: {
					inputId,
					text,
					inputEvidence: "typed",
					draftHistory: { edits: text.length, pasted: false, dropped: false, programmatic: false },
				},
			}),
		});
		expect(response.status).toBe(200);
		return inputId;
	};
}
export async function replay(
	root: string,
	workspaceId: string,
	storage: RecordsStorage,
	auth: LocalAuthority,
	write: (input: ChairRequest) => Promise<ChairReceipt>,
) {
	const device = auth.instanceId;
	const store = await previewStorage(root, device);
	let online = true;
	let accepted: string | null = null;
	const authority = {
		...auth,
		readMonitoring: () => readMonitoringProjection(createDispatchedWorkMonitoringStore().directory),
		readBack: async () => accepted,
		ownerAvailable: async () => online && (await auth.ownerAvailable()),
	};
	const control = new LocalControl(storage, authority);
	let current: string | null = null;
	let wait: Promise<void> | undefined;
	const board = withDelegation(
		store.board,
		control,
		device,
		async () => current,
		async (m) => {
			await wait;
			return classify(m.text);
		},
	);
	const service = new ConversationService(
		board,
		{
			run: async ({ onStart, threadId }) => {
				await onStart(threadId ?? randomUUID(), randomUUID());
				return "已核对";
			},
		},
		store.state,
		store.save,
	);
	const server = createServer(createPreviewHandler(service, board, new Map([["/index.html", "__NONCE__"]])));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("未监听");
		const post = await page(`http://127.0.0.1:${addr.port}`);
		const settled = async (id: string) => {
			await vi.waitFor(async () => expect((await service.snapshot(id)).writable).toBe(true), { timeout: 10000 });
			const event = (await control.read()).inputs.find((i) => i.id === id);
			if (!event) throw new Error("输入未登记");
			return event;
		};
		const one = await settled(await post(initial));
		if (!one.reference) throw new Error("起始决定未落账");
		current = one.reference;
		const decisionId = parseDecisionReference(current)?.decisionId;
		if (!decisionId) throw new Error("编号不完整");
		const request = {
			create: {
				version: 2 as const,
				reference: one.reference,
				operationId: randomUUID(),
				delegationId: randomUUID(),
				workspaceId,
				kind: "create" as const,
				title: "核实附件",
				prompt: initial,
				modelId: "gpt-6.3-astra",
				baseRef: "main",
				permission: "ask_for_every_tool_use" as const,
				startInPlanMode: true,
			},
			reference: one.reference,
			registerId: randomUUID(),
			startId: randomUUID(),
		};
		const first = await delegate(control, write, request);
		const id = first.delegationId;
		const task = { workspaceId, taskId: first.taskId, taskCreatedAt: first.createdAt };
		expect(await delegate(control, write, request)).toEqual(first);
		const received = { id: randomUUID(), kind: "received" as const, source: "turn-1", at: Date.now() };
		await expect(control.report(id, received)).rejects.toThrow("订阅");
		const monitor = createDispatchedWorkMonitoringStore();
		const alert = pendingItemSchema.parse({
			formatVersion: 1,
			id: "unresolved",
			headline: "样例",
			category: "inform",
			subject: { ...task, instanceId: device, conversationSessionId: null },
			source: { kind: "patrol", patrolRunId: "trial" },
			evidence: [],
			confidence: "certain",
			firstDetectedAt: 1,
			detectedAt: 1,
			earliestSignAt: 1,
			lastObservedAt: 1,
			temporaryAction: { state: "none" },
			suggestedNextStep: "查看",
			suggestsNewTask: false,
			status: "open",
			mergeKey: "x",
			occurrenceCount: 1,
			lastOccurrenceKey: "one",
			facts: {},
		});
		await monitor.writePendingItems([
			alert,
			alert,
			{ ...alert, id: "wrong", subject: { ...alert.subject, taskCreatedAt: 0 } },
		]);
		expect(await control.alerts()).toEqual([]);
		await control.subscribe(id, true);
		expect(await control.alerts()).toEqual([{ id: alert.id, occurrence: "one", delegation: id }]);
		await monitor.writePendingItems([{ ...alert, status: "closed" }]);
		expect(await control.alerts()).toEqual([]);
		received.at = Date.now();
		await expect(control.report(id, { ...received, source: "wrong" })).rejects.toThrow("来源");
		const reply = await control.report(id, received);
		expect(reply.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		expect(reply.task_id).toBe(task.taskId);
		accepted = "verified-readback";
		expect((await control.report(id, received)).terminal_delivery_status).toBe("delivered_and_submit_confirmed");
		accepted = null;
		const replacement = new LocalControl(storage, { ...authority, listener: randomUUID(), grantId: randomUUID() });
		await expect(replacement.report(id, { ...received, id: randomUUID() })).rejects.toThrow("订阅");
		expect((await control.report(id, received)).message_id).toBe(reply.message_id);
		expect((await control.status()).lines[0]).toContain("已接收");
		const artifact = (v: string) => ({
			sha: v.repeat(40),
			manifest: sha256Hex(v),
			verification: `check-${v}`,
			delegations: [id],
		});
		const candidate = await control.prepare(artifact("a"));
		const effects: string[] = [];
		const attempt = (token: string, kind: "commit" | "push" | "publish" | "deploy", key = randomUUID()) =>
			control.execute(token, kind, key, (sha) => {
				effects.push(kind + sha);
			});
		const chat = await settled(await post("谢谢，明天见。"));
		expect(chat.result).toBe("unrelated");
		let release = () => {};
		wait = new Promise<void>((ok) => {
			release = ok;
		});
		const twoId = await post(change);
		await expect(attempt(candidate, "commit")).rejects.toThrow("待核实");
		release();
		const two = await settled(twoId);
		expect(two.reference).toBe(`${decisionId}@2`);
		current = two.reference ?? null;
		expect(
			[two.identified, two.verified, two.recorded, two.checked, two.notified].every((t) => t && t >= two.received),
		).toBe(true);
		const queue = async () =>
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId[task.taskId] ?? [];
		const queued = (await queue()).filter((e) => e.deliveryState === "queued");
		expect(queued).toHaveLength(1);
		expect(queued[0].text).toMatch(/^【改口通知 N-[a-f0-9]{10}】\n/u);
		expect(queued[0].provenance?.author).toBe("programmatic");
		expect(queued[0].contextPrefix).toBeUndefined();
		await control.patrol();
		expect(await queue()).toHaveLength(1);
		expect(buildMergedQueuedTaskPromptDeliveryText(queued)).toBe(queued[0].text);
		const kinds = ["commit", "push", "publish", "deploy"] as const;
		for (const k of kinds) await expect(attempt(candidate, k)).rejects.toThrow(/@1[\s\S]*@2/u);
		online = false;
		await expect(attempt(candidate, "deploy")).rejects.toThrow("不可达");
		online = true;
		const ledger = async () => loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
		const answer = (ref: string) =>
			answerDecisionChange(storage, ledger, {
				task,
				decisionId,
				answer: "adapted",
				answering: ref === "withdrawn" ? { kind: "withdrawn" } : { kind: "version", reference: ref },
				explanation: "已按本次约定重新生成并核对",
			});
		const three = await settled(await post(incidental));
		expect(three.reference).toBe(`${decisionId}@3`);
		await expect(answer(`${decisionId}@2`)).rejects.toThrow("现在");
		await answer(`${decisionId}@3`);
		current = three.reference ?? null;
		await expect(attempt(candidate, "deploy")).rejects.toThrow("过期");
		await expect(control.prepare(artifact("a"))).rejects.toThrow("核验");
		const next = await control.prepare(artifact("b"));
		expect(effects).toHaveLength(0);
		for (const k of kinds) await attempt(next, k);
		expect(effects).toEqual(kinds.map((k) => k + artifact("b").sha));
		const q = { owner: device, occurrenceId: "occurrence", questionId: "format", revision: "1" };
		let prior: string | undefined;
		for (const state of ["pending", "held", "answered", "transferred", "unreachable"] as const) {
			await control.question(id, { ...q, state }, prior);
			prior = "1";
			await expect(attempt(next, "deploy")).rejects.toThrow("未落实");
		}
		await expect(control.question(id, { ...q, state: "implemented", evidence: "choice-1" }, "0")).rejects.toThrow();
		await control.question(id, { ...q, state: "implemented", evidence: "choice-1" }, "1");
		await expect(attempt(next, "deploy")).rejects.toThrow("过期");
		const last = await control.prepare(artifact("c"));
		const marker = recordsPaths.gateTaskMarker(storage.rootDirectory, task.taskId);
		await rename(marker, `${marker}.bak`);
		try {
			await expect(attempt(last, "commit")).rejects.toThrow("标记");
		} finally {
			await rename(`${marker}.bak`, marker);
		}
		await writeGateMode(storage.rootDirectory, "record_only", { taskId: null, reason: "演练" }, new Date());
		await expect(attempt(last, "commit")).rejects.toThrow("降档");
		await writeGateMode(storage.rootDirectory, "block", { taskId: null, reason: "恢复" }, new Date());
		await expect(
			new LocalControl(storage, authority, 0).execute(last, "commit", randomUUID(), () => {
				effects.push("unexpected");
			}),
		).rejects.toThrow();
		const unclear = await settled(await post("那个也要改。"));
		expect(unclear.result).toBe("clarify");
		await expect(attempt(last, "commit")).rejects.toThrow("待核实");

		const restored = new LocalControl(storage, authority);
		expect((await restored.status()).lines).toEqual((await control.status()).lines);
		const final = await settled(await post(withdraw));
		expect(final.result).toBe("withdrawn");
		expect((await control.read()).inputs.find((i) => i.id === unclear.id)?.resolvedBy).toBe(final.id);
		await expect(attempt(last, "deploy")).rejects.toThrow("撤回");
		await answer("withdrawn");
		expect((await loadTaskDecisionDependencies(storage)).dependencies).toHaveLength(0);
		await expect(attempt(last, "deploy")).rejects.toThrow("过期");
		const after = await control.prepare(artifact("d"));
		expect(after).not.toBe(last);
		expect(effects).toHaveLength(4);
		await control.report(id, { ...received, id: randomUUID(), at: Date.now(), kind: "completed", source: "turn-2" });
		expect((await service.snapshot()).opening.shortTerm).toContain("已回报");
		await control.subscribe(id, false);
		expect((await control.report(id, received)).message_id).toBe(reply.message_id);
		await expect(control.report(id, { ...received, id: randomUUID() })).rejects.toThrow("订阅");
		// 在同一持久索引中再验证同来源重放。预期版本此时已不是当前版本。
		const index = await loadUtteranceIndex(storage);
		const u = index.utterances.find((u) => u.text === change);
		if (!u) throw new Error("未收录修改");
		const retry = {
			decisionId,
			change: { operationId: two.id, sourceId: u.utteranceId, expected: one.reference },
			content: change,
			strength: "stated_on_its_own" as const,
			quotes: [{ source: "utterance_index" as const, utteranceId: u.utteranceId, quoteText: change }],
			reason: "user_changed_decision" as const,
			recordedBy: null,
		};
		expect((await reviseDecision(storage, index.utterances, retry)).version).toBe(2);
		await expect(reviseDecision(storage, index.utterances, { ...retry, content: "别的内容" })).rejects.toThrow(
			"不一致",
		);
		await expect(
			withdrawDecision(storage, index.utterances, {
				decisionId,
				change: retry.change,
				utteranceId: u.utteranceId,
				quoteText: change,
				recordedBy: null,
			}),
		).rejects.toThrow("不一致");
	} finally {
		await service.close();
		server.close();
		server.closeAllConnections();
		await once(server, "close");
	}
}
