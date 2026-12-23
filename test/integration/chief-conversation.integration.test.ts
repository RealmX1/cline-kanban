import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openIsolatedConversation } from "../../src/chief-of-staff/connection";
import { submission } from "../../src/chief-of-staff/conversation";
import { monitoringItem } from "../../src/cockpit/projection";
import { createCockpitService } from "../../src/cockpit/service";
import { pendingItemSchema } from "../../src/dispatched-work-monitoring/pending-item";
import { runtimeAppRouter } from "../../src/trpc/app-router";
import { createRecordsStorage } from "../../src/user-intent-records/records-storage";
import { loadUtteranceIndex } from "../../src/user-intent-records/utterance-index";
import { browser } from "./cockpit-browser-fixture";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "local-chat-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
const item = monitoringItem(
	pendingItemSchema.parse({
		formatVersion: 1,
		id: "display",
		headline: "调整图例",
		category: "inform",
		subject: {
			instanceId: "demo",
			workspaceId: null,
			taskId: null,
			taskCreatedAt: null,
			conversationSessionId: null,
		},
		source: { kind: "rule", ruleId: "message_not_delivered", originIncidentCode: "demo" },
		confidence: "certain",
		evidence: [],
		firstDetectedAt: 100,
		detectedAt: 100,
		earliestSignAt: 100,
		lastObservedAt: 101,
		temporaryAction: { state: "none" },
		suggestedNextStep: "核实",
		suggestsNewTask: false,
		status: "open",
		mergeKey: "demo",
		occurrenceCount: 1,
		lastOccurrenceKey: "first",
		facts: {},
	}),
	"demo",
	103,
);
const itemRef = { itemId: item.itemId, occurrenceId: item.occurrenceId, revision: item.revision };
const message = () =>
	submission.parse({
		inputId: randomUUID(),
		text: "核对这项",
		itemRef,
		inputEvidence: "typed",
		draftHistory: { edits: 4, pasted: false, dropped: false, programmatic: false },
	});

it("只允许本机本人会话。无装配、代交、双引用、错代次及错修订均不写入", async () => {
	const service = createCockpitService(async () => ({ items: [item], sources: [] }));
	const { context } = browser(service);
	const connection = await openIsolatedConversation(root, "demo", { run: vi.fn() });
	const client = runtimeAppRouter.createCaller({ ...context, chiefConversation: connection }).chiefConversation;
	try {
		expect(await runtimeAppRouter.createCaller(context).chiefConversation.snapshot({})).toBeNull();
		for (const patch of [
			{ hasVerifiedBrowserUiSessionCookie: false },
			{ hasTrustedBrowserOriginForQuotaControlPlane: false },
			{ authenticatedViaInternalCliTokenOnly: true },
			{ requestedWorkspaceId: "example" },
			{ webUiPageLoadRequestOriginNonceBrowserSessionBound: false },
			{ cockpitSessionId: undefined },
			{
				kanbanRequestOriginActorEvidence: {
					...context.kanbanRequestOriginActorEvidence,
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent" as const,
				},
			},
		]) {
			const other = runtimeAppRouter.createCaller({
				...context,
				...patch,
				chiefConversation: connection,
			}).chiefConversation;
			await expect(other.snapshot({})).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(other.send(message())).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(other.waitForChange({ after: "none" })).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		for (const extra of [
			{ conflictRef: { conflictId: "bad", revision: "1" } },
			{ browserSessionId: "pretend" },
			{ kind: "answer" },
			{ itemRef: { ...itemRef, headline: "extra" } },
		]) {
			await expect(client.send({ ...message(), ...extra })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		for (const resource of [
			{ ...itemRef, occurrenceId: "other" },
			{ ...itemRef, revision: "other" },
			{ ...itemRef, questionId: "other" },
		])
			await expect(client.send({ ...message(), itemRef: resource })).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await client.snapshot({}))?.messages).toHaveLength(0);
	} finally {
		await connection.close();
		service.dispose();
	}
});

it("两浏览器共享失效号，按号查回执，来源消失后原号不重发，重启从对话与原话记录恢复", async () => {
	const run = vi.fn(async (_request: { opening: { gaps: string[] } }) => "已记录");
	const records = join(root, "cockpit-intent");
	let available = true;
	const service = createCockpitService(async () => ({ items: available ? [item] : [], sources: [] }));
	const { context } = browser(service);
	const connection = await openIsolatedConversation(root, "demo", { run }, records);
	const client = (name: string) =>
		runtimeAppRouter.createCaller({ ...context, cockpitSessionId: name, chiefConversation: connection })
			.chiefConversation;
	const first = client("phone"),
		second = client("desk");
	const input = message();
	try {
		const initial = await second.snapshot({});
		if (!initial) throw new Error("未连接");
		const wait = second.waitForChange({ after: initial.generation });
		await first.send(input);
		expect(await wait).not.toBe(initial.generation);
		await vi.waitFor(async () =>
			expect((await second.snapshot({ inputId: input.inputId }))?.inputStatus).toBe("completed"),
		);
		available = false;
		service.invalidate();
		const previous = await first.send(input);
		expect(previous?.messages).toMatchObject([{ itemRef, text: input.text }]);
		expect(JSON.stringify(previous)).not.toContain("browserSessionId");
		await expect(second.send({ ...input, itemRef: undefined })).rejects.toMatchObject({ code: "CONFLICT" });
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0].opening.gaps.join(" ")).toContain(itemRef.revision);
		if (!previous) throw new Error("未接收到上次结果");
		const pending = connection.wait(previous.generation);
		await connection.close();
		expect(await pending).toBeNull();
		await expect(first.stop({ inputId: input.inputId })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		const next = await openIsolatedConversation(root, "demo", { run }, records);
		try {
			expect(await next.wait(previous.generation)).not.toBe(previous.generation);
			expect((await next.snapshot(input.inputId))?.messages[0]?.itemRef).toEqual(itemRef);
			const abort = new AbortController();
			const token = (await next.snapshot())?.generation ?? "";
			const stop = next.wait(token, abort.signal);
			abort.abort();
			expect(await stop).toBe(token);
			const index = await loadUtteranceIndex(createRecordsStorage(records));
			expect(index.utterances).toHaveLength(1);
			expect(index.utterances[0]?.spans).toEqual([]);
		} finally {
			await next.close();
		}
	} finally {
		await connection.close();
		service.dispose();
	}
});
