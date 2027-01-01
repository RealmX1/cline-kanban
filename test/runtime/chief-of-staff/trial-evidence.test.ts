import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { submittedPromptSha256 } from "../../../src/agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import * as readiness from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { LocalControl } from "../../../src/chair/local";
import * as candidates from "../../../src/chair/trial-candidate";
import { createTrialEvidence, type TrialEvidenceScope } from "../../../src/chair/trial-evidence";
import { readLargeEvidenceLine } from "../../../src/chair/trial-evidence-native";
import { trialPrompt } from "../../../src/chair/trial-start";
import { runtimeBoardDataSchema, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import { buildMergedQueuedTaskPromptDeliveryText } from "../../../src/core/queued-task-prompt-delivery-merge";
import * as deliveries from "../../../src/core/task-message-injection-ledger";
import { createDispatchedWorkMonitoringStore } from "../../../src/dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../../../src/dispatched-work-monitoring/pending-item";
import { applyAgentIdleGatedProgrammaticInjectionEnqueue } from "../../../src/state/enqueue-agent-idle-gated-programmatic-injection-into-prompt-delivery-queue";
import { runtimeMessageProvenance } from "../../../src/state/message-provenance";
import * as workspace from "../../../src/state/workspace-state";
import { createKanbanHostAccess } from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage } from "../../../src/user-intent-records/records-storage";
import { sha256Hex } from "../../../src/user-intent-records/utterance-index";

let root: string;
const task = { workspaceId: "demo", taskId: "sample", taskCreatedAt: 1 };
const prompt = "请核对示例目录。";
const created = Date.now() - 60000;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "trial-evidence-"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "relations"));
	vi.stubEnv("KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT", join(root, "monitor"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});
const line = (data: unknown) => `${JSON.stringify(data)}\n`;
const intro = (id: string, cwd: string) => line({ type: "session_meta", payload: { id, source: "cli", cwd } });
function turn(thread: string, id: string, when: number, text = prompt) {
	const emit = (n: number, type: string, info: Record<string, unknown>) =>
		line({
			timestamp: new Date(when + n).toISOString(),
			type: "event_msg",
			payload: { type, turn_id: id, thread_id: thread, ...info },
		});
	return (
		emit(0, "task_started", {}) +
		emit(1, "item_completed", {
			item: { type: "UserMessage", id: `message-${id}`, content: [{ type: "input_text", text }] },
		}) +
		emit(2, "task_complete", {})
	);
}
async function fixture() {
	const target: TrialEvidenceScope = {
		...task,
		root,
		workspacePath: root,
		intentRoot: join(root, "intent"),
		instanceId: "machine",
		delegationId: randomUUID(),
		reference: "D-test@1",
		activatedAt: created,
	};
	const thread = randomUUID();
	const path = join(root, `rollout-${thread}.jsonl`);
	await writeFile(path, intro(thread, root));
	const board = runtimeBoardDataSchema.parse({
		columns: [
			{
				id: "in_progress",
				title: "示例",
				cards: [
					{
						id: task.taskId,
						prompt,
						agentId: "codex",
						worktreeMode: "inplace",
						startInPlanMode: false,
						baseRef: "main",
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
		],
	});
	const summary = runtimeTaskSessionSummarySchema.parse({
		taskId: task.taskId,
		agentId: "codex",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		workspacePath: root,
		pid: null,
		startedAt: created,
		updatedAt: created,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: randomUUID(),
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: thread,
			transcriptPath: path,
			observedAt: created,
		},
	});
	const snapshot: workspace.ReadOnlyRegisteredWorkspaceBoardAndSessions = {
		kind: "projection",
		board,
		commitId: null,
		sessions: { [task.taskId]: summary },
	};
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(snapshot);
	const reconnect = async () => {
		const evidence = createTrialEvidence(target);
		let locked = false;
		const control = new LocalControl(
			createRecordsStorage(target.intentRoot),
			{
				instanceId: target.instanceId,
				grantId: randomUUID(),
				listener: randomUUID(),
				withGrant: async (action) => {
					locked = true;
					try {
						return await action();
					} finally {
						locked = false;
					}
				},
				host: createKanbanHostAccess({
					sendProgramMessage: vi.fn(),
					describeNativeAcceptance: () => null,
					queryTaskCreatorCategory: async () => null,
				}),
				verifyTask: async (id, t) => id === target.delegationId && t.taskCreatedAt === task.taskCreatedAt,
				ownerAvailable: async () => true,
				reject: () => false,
				verifyReporter: evidence.verifyReporter,
				readBack: evidence.readBack,
				readMonitoring: evidence.readMonitoring,
			},
			2000,
			target.root,
		);
		await control.bind(target.delegationId, task, target.reference);
		return { control, evidence, locked: () => locked };
	};
	return { thread, path, board, summary, snapshot, target, reconnect };
}

it("暂停时多轮回报保留原号，重订后锁外递交，接受后断管同号补证", async () => {
	const { thread, path, target, reconnect } = await fixture();
	const first = await reconnect();
	await first.control.subscribe(target.delegationId, true);
	await first.evidence.observe();
	expect((await first.evidence.projection()).received).toBeUndefined();
	await appendFile(path, turn(thread, "first", created + 1) + turn(thread, "second", created + 21));
	await first.evidence.observe();
	expect((await first.evidence.projection()).received).toBe(true);
	const delivery = vi.fn(async () => null);
	await first.evidence.pump(first.control, delivery, () => false);
	expect(delivery).not.toHaveBeenCalled();
	const next = await reconnect();
	await expect(next.evidence.pump(next.control, delivery, () => true)).rejects.toThrow("订阅");
	await next.control.subscribe(target.delegationId, true);
	await next.evidence.observe();
	const sent = new Map<string, string>();
	await next.evidence.pump(
		next.control,
		async (r) => {
			expect(next.locked()).toBe(false);
			sent.set(r.requestId, "original");
			return null;
		},
		() => true,
	);
	expect(sent.size).toBe(1);
	expect((await next.evidence.projection()).reports[0]).toContain("未知");
	const last = await reconnect();
	await last.control.subscribe(target.delegationId, true);
	const resume = vi.fn(async ({ requestId }: { requestId: string }) => {
		if (!sent.has(requestId)) sent.set(requestId, randomUUID());
		return sent.get(requestId) ?? null;
	});
	await Promise.all([
		last.evidence.pump(last.control, resume, () => true),
		last.evidence.pump(last.control, resume, () => true),
	]);
	await last.evidence.observe();
	await last.evidence.pump(last.control, resume, () => true);
	expect(sent.size).toBe(3);
	expect(resume).toHaveBeenCalledTimes(3);
	expect((await last.evidence.projection()).reports.filter((r) => r.includes("全局 Agent 已收到"))).toHaveLength(3);
	const report = (await last.control.read()).work[0].reports[0];
	expect(await last.evidence.readBack(target.delegationId, report.id, report.source)).toBe("original");
	expect(await last.evidence.readBack("wrong", report.id, report.source)).toBeNull();
	expect(await last.evidence.verifyReporter({ ...task, taskCreatedAt: 2 }, report.source, report.kind)).toBeNull();
	const file = (await readdir(root)).find((name) => name.startsWith("trial-evidence-"));
	if (!file) throw new Error("缺少回报账");
	expect(await readFile(join(root, file), "utf8")).not.toContain(prompt);
});

it("原生首条不同、转录归属不符或中间有坏行时不认同文输入，不越过坏行", async () => {
	const { thread, path, target } = await fixture();
	const evidence = createTrialEvidence(target);
	const records = turn(thread, "first", created + 1, "其他工作") + turn(thread, "second", created + 5);
	await writeFile(path, intro(thread, "/wrong") + records);
	await evidence.observe();
	expect((await evidence.projection()).reports).toEqual(["部分回报来源待核实"]);
	await writeFile(path, `${intro(thread, root) + records}{\n${turn(thread, "late", created + 9)}`);
	await evidence.observe();
	await evidence.observe();
	const result = await evidence.projection();
	expect(result.received).toBeUndefined();
	expect(result.reports.filter((s) => s.includes("一轮"))).toHaveLength(2);
	expect(result.reports).toContain("部分回报来源待核实");
	expect(result.candidate).toContain("未知");
});

it("主会话交接后分别核实两个窗口，过滤接任前和降级后的事件", async () => {
	const { thread, path, board, snapshot, summary, target } = await fixture();
	const evidence = createTrialEvidence(target);
	await evidence.observe();
	const successor = randomUUID();
	const next = join(root, `rollout-${successor}.jsonl`);
	await appendFile(path, turn(thread, "first", created + 3) + turn(thread, "side", created + 20));
	await writeFile(
		next,
		intro(successor, root) + turn(successor, "old", created + 6) + turn(successor, "next", created + 25),
	);
	const card = board.columns[0].cards[0];
	card.mainTaskConversationSessionId = "next";
	card.taskMainSessionHandover = {
		handoverId: randomUUID(),
		sourceTaskConversationSessionId: task.taskId,
		targetTaskConversationSessionId: "next",
		createdAt: created + 10,
		updatedAt: created + 15,
		status: "completed",
		reportDeliveryStartedAt: created + 13,
		reportDeliveryAttempt: 1,
		userContextNotes: "",
		additionalPlanReferencePaths: [],
		materialDirectoryPath: null,
		errorMessage: null,
		destination: { kind: "new_agent_session", agentId: "codex" },
	};
	snapshot.sessions.next = {
		...summary,
		taskId: "next",
		taskConversationSessionMetadata: {
			workspaceTaskId: task.taskId,
			taskConversationSessionRole: "main",
			taskConversationSessionContextSource: "main",
			parentTaskConversationSessionId: null,
			sideSessionCreatedAt: created + 12,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		},
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: successor,
			transcriptPath: next,
			observedAt: created + 15,
		},
	};
	await evidence.observe();
	const result = await evidence.projection();
	expect(result.received).toBe(true);
	expect(result.reports.filter((s) => s.includes("一轮"))).toHaveLength(2);
	expect(result.reports).not.toContain("部分回报来源待核实");

	// 错过两次切主。未证明的中间区间留为未知，仍读当前主会话后续的新回合。
	card.mainTaskConversationSessionId = "end";
	card.taskMainSessionHandover = {
		...card.taskMainSessionHandover,
		handoverId: randomUUID(),
		sourceTaskConversationSessionId: "middle",
		targetTaskConversationSessionId: "end",
		createdAt: created + 50,
		updatedAt: created + 55,
		reportDeliveryStartedAt: created + 53,
	};
	const latest = randomUUID();
	const pathAfter = join(root, `rollout-${latest}.jsonl`);
	await appendFile(next, turn(successor, "unattributed", created + 40));
	await writeFile(
		pathAfter,
		intro(latest, root) + turn(latest, "prior", created + 47) + turn(latest, "accepted", created + 60),
	);
	snapshot.sessions.end = {
		...snapshot.sessions.next,
		taskId: "end",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: latest,
			transcriptPath: pathAfter,
			observedAt: created + 55,
		},
	};
	await evidence.observe();
	const recovered = createTrialEvidence(target);
	await appendFile(pathAfter, turn(latest, "continued", created + 70));
	await recovered.observe();
	const after = await recovered.projection();
	expect(after.reports).toContain("部分回报来源待核实");
	expect(after.reports.filter((s) => s.includes("一轮"))).toHaveLength(4);
});

it("只凭投递状态不认已经收到，原生事件必须匹配被核准的派送号和线程", async () => {
	const { thread, target } = await fixture();
	const record = deliveries.createPendingTaskMessageInjectionRecord({
		taskId: task.taskId,
		idempotencyKey: "follow",
		source: "chief_of_staff",
		promptSha256: "a".repeat(64),
		nowIso: new Date(created + 10).toISOString(),
	});
	record.attempt_id = task.taskId;
	vi.spyOn(deliveries, "readTaskMessageInjectionLedger").mockResolvedValue([record]);
	target.readDeliveries = async () => [{ deliveryId: "follow", status: "delivered" }];
	const evidence = createTrialEvidence(target);
	await evidence.observe();
	expect((await evidence.projection()).reports).toEqual([]);
	record.codex_native_prompt_delivery_evidence = {
		nativeSessionId: "another",
		nativeTurnId: "later",
		nativeUserMessageId: "native",
		clientUserMessageId: "request",
	};
	await evidence.observe();
	expect((await evidence.projection()).reports).toEqual([]);
	record.codex_native_prompt_delivery_evidence.nativeSessionId = thread;
	await evidence.observe();
	expect((await evidence.projection()).reports[0]).toContain("收到跟进");
	expect((await evidence.projection()).received).toBeUndefined();
	vi.mocked(deliveries.readTaskMessageInjectionLedger).mockClear();
	await evidence.observe();
	expect(deliveries.readTaskMessageInjectionLedger).not.toHaveBeenCalled();
});

it("暂停期间发生并关闭的监控从追加档案补读，不重推历史或混入别的卡代次", async () => {
	const { target } = await fixture();
	const store = createDispatchedWorkMonitoringStore();
	const item = pendingItemSchema.parse({
		formatVersion: 1,
		id: "alert",
		headline: "示例",
		category: "inform",
		subject: { ...task, instanceId: target.instanceId, conversationSessionId: null },
		source: { kind: "patrol", patrolRunId: "demo" },
		evidence: [],
		confidence: "certain",
		firstDetectedAt: created,
		detectedAt: created,
		earliestSignAt: created,
		lastObservedAt: created,
		temporaryAction: { state: "none" },
		suggestedNextStep: "查看",
		suggestsNewTask: false,
		status: "open",
		mergeKey: "a",
		occurrenceCount: 1,
		lastOccurrenceKey: "first",
		facts: {},
	});
	await store.appendEvents(
		[
			{ type: "reported", at: created - 1, itemId: item.id, item },
			{ type: "reported", at: created + 1, itemId: item.id, item },
			{ type: "closed", at: created + 2, itemId: item.id, item: { ...item, status: "closed" } },
			{
				type: "reported",
				at: created + 3,
				itemId: item.id,
				item: { ...item, subject: { ...item.subject, taskCreatedAt: 2 } },
			},
		],
		created,
	);
	await store.writePendingItems([]);
	const evidence = createTrialEvidence(target);
	await evidence.observe();
	await createTrialEvidence(target).observe();
	const result = await evidence.projection();
	expect(result.reports).toHaveLength(2);
	expect(result.reports[1]).toContain("已关闭");

	// 超过单页的监控归档仍能提取受管卡及发生号，不把附加内容投递给助理。
	const huge = "x".repeat(4 * 1024 * 1024 + 1);
	await store.appendEvents(
		[
			{
				type: "reported",
				at: created + 4,
				itemId: item.id,
				item: { ...item, facts: { huge }, lastOccurrenceKey: "later" },
			},
			{
				type: "closed",
				at: created + 5,
				itemId: item.id,
				item: { ...item, lastOccurrenceKey: "later", status: "closed" },
			},
		],
		created + 4,
	);
	await evidence.observe();
	await evidence.observe();
	const recovered = await evidence.projection();
	expect(recovered.reports).toHaveLength(4);
	expect(recovered.reports).not.toContain("部分回报来源待核实");
});

it("等待账本期间出现的原生事件立即入账，未来时间仍拒收", async () => {
	const { thread, path, target } = await fixture();
	let now = created + 10;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	target.readDeliveries = async () => {
		now = created + 20;
		return [];
	};
	await appendFile(path, turn(thread, "new", created + 12));
	const evidence = createTrialEvidence(target);
	await evidence.observe();
	const first = await evidence.projection();
	expect(first.received).toBe(true);
	expect(first.reports).not.toContain("部分回报来源待核实");
	await appendFile(path, turn(thread, "future", created + 30));
	await evidence.observe();
	expect((await evidence.projection()).reports).toContain("部分回报来源待核实");
});

it("大行转录与后续新回合均可核实，较早的待收状态仍可辨认", async () => {
	const { thread, path, target } = await fixture();
	const evidence = createTrialEvidence(target);
	const payload = { type: "function_call_output", output: "x".repeat(8 * 1024 * 1024 + 1) };
	await appendFile(
		path,
		line({ type: "response_item", payload }) +
			Array.from({ length: 7 }, (_, i) => turn(thread, `turn-${i}`, created + 10 * i + 1)).join(""),
	);
	await evidence.observe();
	await evidence.observe();
	const result = await evidence.projection();
	expect(result.received).toBe(true);
	expect(result.reports.join(" ")).toContain("执行卡已收到原要求");
	expect(result.reports).not.toContain("部分回报来源待核实");
});

it("既无候选亦无新回合时不随每次输出重查，完成下一回合立即复核", async () => {
	const { thread, path, board, target } = await fixture();
	board.columns[0].cards[0].worktreeMode = "branch";
	const inspect = vi.spyOn(candidates, "inspectCandidate").mockResolvedValue(null);
	const evidence = createTrialEvidence(target);
	await appendFile(path, turn(thread, "first", created + 5));
	await evidence.observe();
	await evidence.observe();
	expect(inspect).toHaveBeenCalledTimes(1);
	await appendFile(path, turn(thread, "next", created + 10));
	await evidence.observe();
	expect(inspect).toHaveBeenCalledTimes(2);
});

it("只认实际首启操作绑定的包装题面，活会话可先于快照，游标边界受损不继续", async () => {
	const { target, thread, path, summary, snapshot } = await fixture();
	const expected = trialPrompt({ prompt, title: "样书" }, target.reference, "改成只检查日期。\n版次待定。");
	const handed = `Attached reference images:\n1. /temporary/cover.png (cover.png)\n\nTask:\n${expected}`;
	target.startId = randomUUID();
	target.initialPromptSha256 = submittedPromptSha256(expected);
	target.liveSummary = () => summary;
	snapshot.sessions = {};
	const launch = vi.mocked(vi.spyOn(readiness, "readBacklogTaskStartReadinessOperation"), {
		partial: true,
		deep: true,
	});
	const base = {
		agentProcessLaunchMayHaveBegunAtEpochMs: created + 5,
		initialPromptSha256: submittedPromptSha256(expected),
		handedInitialPromptSha256: submittedPromptSha256(handed),
	};
	launch
		.mockResolvedValueOnce({ ...base, acceptedRequestOriginEvidence: { verifiedChairOperation: randomUUID() } })
		.mockResolvedValue({ ...base, acceptedRequestOriginEvidence: { verifiedChairOperation: target.startId } });
	await appendFile(path, turn(thread, "early", created + 1) + turn(thread, "begin", created + 10, handed));
	const evidence = createTrialEvidence(target);
	await evidence.observe();
	expect((await evidence.projection()).received).toBeUndefined();
	await evidence.observe();
	expect((await evidence.projection()).received).toBe(true);
	await writeFile(
		path,
		intro(thread, root) +
			turn(thread, "early", created + 1) +
			turn(thread, "other", created + 10, handed) +
			turn(thread, "later", created + 20),
	);
	await evidence.observe();
	const result = await evidence.projection();
	expect(result.reports).toContain("部分回报来源待核实");
	expect(result.reports.filter((r) => r.includes("一轮"))).toHaveLength(1);
});

it.each(["bare", "no reference", "no body", "unverified wrapper"])(
	"首发遗漏签发内容 %s，同文补发不能冒充首轮",
	async (kind) => {
		const { target, thread, path } = await fixture();
		const body = "改成只检查日期。";
		const expected = trialPrompt({ prompt, title: "样书" }, target.reference, body);
		const submitted =
			kind === "bare"
				? prompt
				: kind === "no reference"
					? expected.replace(target.reference, "")
					: kind === "no body"
						? expected.replace(body, "")
						: `说明\n${expected}`;
		target.startId = randomUUID();
		target.initialPromptSha256 = submittedPromptSha256(expected);
		const read = vi.mocked(vi.spyOn(readiness, "readBacklogTaskStartReadinessOperation"), {
			partial: true,
			deep: true,
		});
		read.mockResolvedValue({
			agentProcessLaunchMayHaveBegunAtEpochMs: created + 5,
			acceptedRequestOriginEvidence: { verifiedChairOperation: target.startId },
			initialPromptSha256: target.initialPromptSha256,
			handedInitialPromptSha256: submittedPromptSha256(submitted),
		});
		await appendFile(path, turn(thread, "first", created + 10, submitted));
		const signed = createTrialEvidence(target);
		await signed.observe();
		const bad = await signed.projection();
		expect(bad.received).toBeUndefined();
		expect(bad.reports.join(" ")).toContain("不符");
		expect(bad.reports.join(" ")).not.toContain("一轮");
		await appendFile(path, turn(thread, "later", created + 20, expected));
		const restart = createTrialEvidence({ ...target, initialPromptSha256: undefined });
		await restart.observe();
		expect((await restart.projection()).received).toBeUndefined();
		expect((await restart.projection()).candidate).toContain("未知");
	},
);

it("未拉起后换首启号，旧账仍可独立读取；同号重签复用原账", async () => {
	const { target, thread, path } = await fixture();
	const a = { ...target, startId: randomUUID(), initialPromptSha256: submittedPromptSha256(prompt) };
	const b = { ...target, startId: randomUUID(), initialPromptSha256: submittedPromptSha256(prompt) };
	const read = vi.mocked(vi.spyOn(readiness, "readBacklogTaskStartReadinessOperation"), { partial: true, deep: true });
	const original = { verifiedChairOperation: a.startId };
	read.mockResolvedValueOnce({
		acceptedRequestOriginEvidence: original,
		agentProcessLaunchMayHaveBegunAtEpochMs: null,
	});
	await createTrialEvidence(a).observe();
	const names = async () => (await readdir(root)).filter((name) => name.startsWith("trial-evidence-"));
	const [oldName] = await names();
	const old = await readFile(join(root, oldName), "utf8");
	await appendFile(path, turn(thread, "retry", created + 10));
	read.mockResolvedValue({
		acceptedRequestOriginEvidence: { verifiedChairOperation: b.startId },
		agentProcessLaunchMayHaveBegunAtEpochMs: created + 5,
		initialPromptSha256: submittedPromptSha256(prompt),
	});
	await createTrialEvidence(b).observe();
	const resumed = createTrialEvidence(b);
	await resumed.observe();
	expect((await resumed.projection()).received).toBe(true);
	expect((await resumed.projection()).reports).toHaveLength(2);
	expect((await createTrialEvidence(a).projection()).received).toBeUndefined();
	expect(await readFile(join(root, oldName), "utf8")).toBe(old);
	expect(await names()).toHaveLength(2);
	await createTrialEvidence(target).observe();
	expect(await names()).toContain(`trial-evidence-${sha256Hex(target.delegationId)}.json`);
});

it("首条之前的超长助理消息及首条之后的超长用户消息均不需要正文", async () => {
	const { target, thread, path } = await fixture();
	const evidence = createTrialEvidence(target);
	const [begin, input, done] = turn(thread, "first", created + 2)
		.trimEnd()
		.split("\n");
	const huge = "a".repeat(8 * 1024 * 1024 + 1);
	const oversized = (type: string, id: string) =>
		line({
			type: "event_msg",
			timestamp: new Date(created + 3).toISOString(),
			payload: {
				type: "item_completed",
				turn_id: "first",
				thread_id: thread,
				item: { content: [{ type: "input_text", text: huge }], type, id },
			},
		});
	await appendFile(
		path,
		`${begin}\n${oversized("AgentMessage", "agent")}${input}\n${oversized("UserMessage", "later")}${done}\n${turn(thread, "second", created + 20)}`,
	);
	// 每轮最多一个正常页或一条大行。
	for (let i = 0; i < 5; i++) await evidence.observe();
	const result = await evidence.projection();
	expect(result.received).toBe(true);
	expect(result.reports.filter((text) => text.includes("一轮"))).toHaveLength(2);
	expect(result.reports).not.toContain("部分回报来源待核实");
});

it("首条输入有大附件时核正文，正文超出核验预算则不跳至后来的同文输入", async () => {
	const { target, thread, path } = await fixture();
	const [begin, input, done] = turn(thread, "first", created + 1)
		.trimEnd()
		.split("\n");
	const huge = "x".repeat(8 * 1024 * 1024 + 1);
	const event = JSON.parse(input);
	event.payload.item.content.push({ type: "image", image_url: huge });
	await appendFile(path, `${begin}\n${line(event)}${done}\n`);
	const evidence = createTrialEvidence(target);
	for (let i = 0; i < 3; i++) await evidence.observe();
	expect((await evidence.projection()).received).toBe(true);
	event.payload.item.content = [{ type: "input_text", text: huge }];
	await writeFile(
		path,
		`${intro(thread, root)}${begin}\n${line(event)}${done}\n${turn(thread, "later", created + 20)}`,
	);
	const another = createTrialEvidence({ ...target, delegationId: randomUUID() });
	await another.observe();
	await another.observe();
	expect(await another.projection()).toMatchObject({ reports: ["部分回报来源待核实"], received: undefined });
	event.payload.item.content = [];
	await writeFile(
		path,
		`${intro(thread, root)}${begin}\n${line(event)}${done}\n${turn(thread, "later", created + 20)}`,
	);
	const missing = createTrialEvidence({ ...target, delegationId: randomUUID() });
	await missing.observe();
	expect(await missing.projection()).toMatchObject({ reports: ["部分回报来源待核实"], received: undefined });
});

it("流式压缩源按前缀扫描一次，停在当前行的原始边界", async () => {
	const header = "header\n";
	const data = line({ type: "event_msg", extra: "d".repeat(1024 * 1024) });
	const bytes = Buffer.from(`${header}${data}{broken`);
	const read = vi.fn(async () => {
		throw new Error("不能反复从头解压");
	});
	const scanPrefix = vi.fn(async (end: number, inspect: (chunk: Uint8Array) => unknown) => {
		for (let i = 0; i < end; i += 1024) if (inspect(bytes.subarray(i, i + 1024)) === false) break;
	});
	const result = await readLargeEvidenceLine(
		{ read, scanPrefix, streamingRangeReads: true },
		header.length,
		bytes.length,
		/^type$/u,
	);
	expect(result.end).toBe(header.length + data.length);
	expect(JSON.parse(result.line)).toEqual({ type: "event_msg" });
	expect(scanPrefix).toHaveBeenCalledTimes(1);
	expect(read).not.toHaveBeenCalled();
});

it("进展回报按原生会话核实，模型收到后立即暂停，重签仅补账", async () => {
	const { target, thread, summary, reconnect } = await fixture();
	const progress = {
		progressEntryId: "first",
		progressText: "未核实的材料正文",
		progressMutationFingerprint: "sample",
		outcome: "in_progress" as const,
		recordedAt: created + 20,
		updatedAt: created + 20,
		owningKanbanTaskConversationSessionId: task.taskId,
		owningNativeConversationSessionId: thread,
		owningRuntimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
	};
	summary.agentWorkProgressEntries = [
		progress,
		{ ...progress, progressEntryId: "other", owningNativeConversationSessionId: randomUUID() },
	];
	const first = await reconnect();
	await first.control.subscribe(target.delegationId, true);
	await first.evidence.observe();
	let active = true;
	const deliver = vi.fn(async ({ text }: { text: string }) => {
		expect(text).not.toContain(progress.progressText);
		active = false;
		return "accepted";
	});
	await first.evidence.pump(first.control, deliver, () => active);
	const next = await reconnect();
	await next.control.subscribe(target.delegationId, true);
	await next.evidence.observe();
	await next.evidence.pump(next.control, deliver, () => true);
	expect(deliver).toHaveBeenCalledTimes(1);
	expect((await next.control.read()).work[0].reports).toHaveLength(1);
	expect((await next.evidence.projection()).reports).toEqual(["执行卡已登记进展，全局 Agent 已收到"]);
});
it("旧回报只有提交意图时单独保留未知，不阻断后来收到的原始回报", async () => {
	const { thread, path, target, reconnect } = await fixture();
	const { control, evidence } = await reconnect();
	await control.subscribe(target.delegationId, true);
	await appendFile(path, turn(thread, "first", created + 1) + turn(thread, "next", created + 17));
	await evidence.observe();
	let missing = "";
	const deliver = async ({ requestId }: { requestId: string }) => {
		missing ||= requestId;
		return requestId === missing ? null : randomUUID();
	};
	await evidence.pump(control, deliver, () => true);
	await evidence.pump(control, deliver, () => true);
	const view = await evidence.projection();
	expect(view.reports[0]).toContain("未知");
	expect(view.reports.filter((line) => line.includes("全局 Agent 已收到"))).toHaveLength(2);
});
it("终端投递改口需原号、摘要、已确认投递及同线程的原生输入同时吻合", async () => {
	const { thread, path, target } = await fixture();
	const id = "user-intent-N-1234567890-1";
	const body = "【改口通知 N-1234567890】\n这是程序发的通知，不是用户亲手输入。\n\n新的要求";
	const digest = sha256Hex(body);
	const record = deliveries.createPendingTaskMessageInjectionRecord({
		taskId: task.taskId,
		idempotencyKey: id,
		source: "chief_of_staff",
		promptSha256: digest,
		nowIso: new Date(created + 10).toISOString(),
	});
	record.attempt_id = task.taskId;
	vi.spyOn(deliveries, "readTaskMessageInjectionLedger").mockResolvedValue([record]);
	target.readDeliveries = async () => [{ deliveryId: id, status: "unknown", revisionDigest: digest }];
	const proof = createTrialEvidence(target);
	await appendFile(path, turn(thread, "initial", created + 3) + turn(thread, "early", created + 12, body));
	await proof.observe();
	expect((await proof.acknowledged()).size).toBe(0);
	record.terminal_delivery_status = "delivered_and_submit_confirmed";
	await appendFile(
		path,
		turn(thread, "altered", created + 20, body + "另加一句") + turn(randomUUID(), "foreign", created + 30, body),
	);
	await proof.observe();
	expect((await proof.acknowledged()).size).toBe(0);
	// 按出队实发内容生成原生转录。改口通知须保留原始首行和全文摘要。
	const { next } = applyAgentIdleGatedProgrammaticInjectionEnqueue(
		{ entriesByTaskId: {} },
		{
			taskId: task.taskId,
			queueEntryId: id,
			injectionLedgerIdempotencyKey: id,
			injectionSource: "chief_of_staff",
			provenance: runtimeMessageProvenance("programmatic_injection", "after_agent_turn"),
			text: body,
			agentIdleWaitDeadlineAtEpochMs: created + 60_000,
		},
		created + 10,
	);
	const sent = buildMergedQueuedTaskPromptDeliveryText(next.entriesByTaskId[task.taskId]);
	await appendFile(path, turn(thread, "accepted", created + 40, sent));
	await proof.observe();
	expect(await proof.acknowledged()).toEqual(new Set([sha256Hex(id)]));
	await proof.observe();
	expect((await proof.projection()).reports.filter((s) => s.includes("收到跟进"))).toHaveLength(1);
});
