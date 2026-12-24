import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as releases from "../../../src/chair/trial-release";
import { readTrialWaiting } from "../../../src/chair/trial-waiting";
import { readLookupFacts, safeLookupCatalog, safeLookupReply } from "../../../src/chief-of-staff/board-port";
import { querySource } from "../../../src/chief-of-staff/lookup";
import { nativeItem } from "../../../src/cockpit/projection";
import * as questions from "../../../src/cockpit/questions";
import * as records from "../../../src/cockpit/records";
import {
	runtimeBoardDataSchema,
	runtimeTaskSessionSummarySchema,
	taskAskFileSchema,
} from "../../../src/core/api-contract";
import { cockpitEvidenceSchema } from "../../../src/core/cockpit-contract";
import * as devices from "../../../src/peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation";
import * as decisions from "../../../src/state/agent-raised-pending-user-decision-store";
import * as workspace from "../../../src/state/workspace-state";
import { createRecordsStorage, recordsPaths } from "../../../src/user-intent-records/records-storage";
import * as utteranceIndex from "../../../src/user-intent-records/utterance-index";

let root: string;
const task = { instanceId: "studio", workspaceId: "print", taskId: "paper", taskCreatedAt: 100 };
const nativeSessionId = "session-known";
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "trial-facts-"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "relations"));
	vi.spyOn(workspace, "listWorkspaceIndexEntries").mockResolvedValue([
		{ workspaceId: task.workspaceId, repoPath: root },
	]);
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});
function fixture() {
	const card = {
		id: task.taskId,
		title: "样张装订",
		prompt: "仅作为原题面。",
		taskDescription: "确认装订后的开合方式。",
		agentId: "codex",
		worktreeMode: "branch",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: task.taskCreatedAt,
		updatedAt: 200,
	};
	const board = runtimeBoardDataSchema.parse({ columns: [{ id: "review", title: "审核", cards: [card] }] });
	const session = runtimeTaskSessionSummarySchema.parse({
		taskId: card.id,
		agentId: card.agentId,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		workspacePath: root,
		pid: null,
		startedAt: 120,
		updatedAt: 200,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: randomUUID(),
		agentNativeConversationSessionIdentity: {
			nativeSessionId,
			sourceAgentId: "codex",
			transcriptPath: join(root, "history"),
			observedAt: 125,
		},
		agentWorkProgressEntries: ["已整理图稿。", "吸收了一次基线 abcdef0，仍需确定封面。"].map((progressText, i) => ({
			progressEntryId: String(i),
			progressText,
			outcome: "in_progress",
			recordedAt: 130 + i,
			updatedAt: 130 + i,
			owningKanbanTaskConversationSessionId: card.id,
			owningNativeConversationSessionId: nativeSessionId,
			owningRuntimeSessionIncarnationId: null,
			progressMutationFingerprint: "progress",
		})),
	});
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue({
		kind: "projection",
		commitId: null,
		board,
		sessions: { [card.id]: session },
	});
	const release = vi.spyOn(releases, "readTrialReleases").mockResolvedValue(new Map());
	const pending = vi.spyOn(decisions, "readAgentRaisedPendingUserDecisions").mockResolvedValue([]);
	const storage = createRecordsStorage(root);
	const get = () =>
		readLookupFacts(
			storage,
			task.instanceId,
			{
				inputId: randomUUID(),
				instanceId: task.instanceId,
				task,
				text: "装订安排如何？",
				terms: [],
				cockpit: { status: "blocked" },
			},
			{ releases: releases.readTrialReleases, waiting: readTrialWaiting },
		);
	const selected = board.columns[0]?.cards[0];
	if (!selected) throw new Error("缺少合成卡");
	return { session, selected, release, pending, get };
}

it("只给同卡同代的简介和最近进展，发布状态只信专用读取器，审核列本身不算等用户", async () => {
	const { get, session, release } = fixture();
	const card = (await get()).cards[0];
	expect(card).toMatchObject({
		description: "确认装订后的开合方式。",
		progress: "吸收了一次基线 abcdef0，仍需确定封面。",
		release: "看不出",
	});
	expect(card?.waiting).toBeUndefined();
	expect(JSON.stringify(card)).not.toMatch(/已整理图稿|原题面|session-known|history/);
	expect(release).toHaveBeenCalledWith({ instanceId: task.instanceId, workspaceId: task.workspaceId }, [
		{ taskId: task.taskId, taskCreatedAt: task.taskCreatedAt, workspacePath: root },
	]);
	release.mockResolvedValueOnce(new Map([[task.taskId, "进了公开主干没上线"]]));
	expect((await get()).cards[0]?.release).toBe("进了公开主干没上线");
	session.startedAt = task.taskCreatedAt - 1;
	expect((await get()).cards[0]?.progress).toBeUndefined();
	expect(release.mock.calls.at(-1)?.[1][0]?.workspacePath).toBeUndefined();
});

it("卡片与原话同时开始读取，原话读取失败不丢同代卡片", async () => {
	const { get } = fixture();
	let cardRead = false;
	const board = vi.mocked(workspace.readRegisteredWorkspaceBoardAndSessionsReadOnly);
	const snapshot = await board(root, task.workspaceId);
	board.mockImplementationOnce(async () => {
		cardRead = true;
		return snapshot;
	});
	let parallel = false;
	vi.spyOn(utteranceIndex, "loadUtteranceIndex").mockImplementationOnce(async () => {
		await Promise.resolve();
		parallel = cardRead;
		throw new Error("模拟原话来源中断");
	});
	const result = await get();
	expect(parallel).toBe(true);
	expect(result.cards[0]?.taskId).toBe(task.taskId);
	expect([...result.gaps].join(" ")).toContain("决定记录未读全");
});

it("含路径的说明与进展不传给模型，受限卡片按全文检查", async () => {
	const { get, selected, session } = fixture();
	selected.taskDescription = "附件 /private/example/test.pdf";
	const last = session.agentWorkProgressEntries?.at(-1);
	if (!last) throw Error("缺少进展");
	last.progressText = "图稿在 /tmp/hidden.pdf";
	const visible = (await get()).cards[0];
	expect(visible?.title).toBe("样张装订");
	expect(visible?.description).toBeUndefined();
	expect(visible?.progress).toBeUndefined();
	selected.taskDescription = "甲".repeat(500) + "rate limit exceeded";
	expect((await get()).cards).toHaveLength(0);
});

function nativeQuestion(): decisions.PersistedAgentRaisedPendingUserDecision {
	return {
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		nativeConversationSessionId: nativeSessionId,
		agentId: "codex",
		binding: { workspaceTaskId: task.taskId, taskCreatedAt: task.taskCreatedAt, conversationSessionId: task.taskId },
		decisionId: "sample",
		sessionTransport: "pty_terminal",
		decisionKind: "ordinary_user_question",
		questionMarkdown: "样张用哪种装订？",
		options: [{ optionId: "a", label: "线装" }],
		allowsFreeformAnswer: true,
		askedAt: 180,
		graceDeadlineAt: null,
		reclaimedAt: null,
		originRuntimeSessionIncarnationId: null,
		originTurnSequence: 1,
		sourceHarnessSignal: "sample",
		status: "pending",
		supersededByDecisionId: null,
		answer: null,
		answerDeliveryState: "not_answered",
		answerDeliveryIdempotencyKey: "example",
		lastAnswerDeliveryFailureReason: null,
		createdAt: 180,
		updatedAt: 180,
		payloadSchemaVersion: 1,
	};
}

it("待答题面须与当前会话和卡代相符，选项内的受限信息拦住整题", async () => {
	const { get, pending, session } = fixture();
	const item = nativeQuestion();
	pending.mockResolvedValue([item]);
	expect((await get()).cards[0]?.waiting).toContain(item.questionMarkdown);
	pending.mockResolvedValue([{ ...item, nativeConversationSessionId: "older" }]);
	expect((await get()).cards[0]?.waiting).toBeUndefined();
	pending.mockResolvedValue([{ ...item, status: "answered" }]);
	expect((await get()).cards[0]?.waiting).toBeUndefined();
	pending.mockResolvedValue([{ ...item, options: [{ optionId: "other", label: "usage limit" }] }]);
	expect((await get()).cards[0]?.waiting).toBeUndefined();
	pending.mockResolvedValue([]);
	session.userTurnKind = "plan_review";
	expect((await get()).cards[0]?.waiting).toContain("审核计划");
});

it("干净空闲回收后只读展示原生待答，不把失败、不同原生身份或跨代标记当作证据", async () => {
	const { get, session, pending } = fixture();
	const generation = session.runtimeSessionIncarnationId;
	if (!generation) throw Error("缺少合成会话代次");
	session.liveness = "exited";
	session.userTurnKind = "question";
	session.agentSessionRuntimeReclamationOutcome = {
		runtimeSessionIncarnationId: generation,
		sessionTransport: "pty_terminal",
		reclamationTrigger: "response_generation_grace_period_expired",
		attemptedAt: 190,
		completedAt: 195,
		rootProcessExitConfirmed: true,
		descendantProcessesExitConfirmed: true,
		survivingDescendantPids: [],
		usedForcefulEscalation: false,
		releasedResources: [],
		failureReason: null,
		nextRetryAt: null,
	};
	const item = { ...nativeQuestion(), reclaimedAt: 190, originRuntimeSessionIncarnationId: generation };
	pending.mockResolvedValue([item]);
	expect((await get()).cards[0]?.waiting).toContain(item.questionMarkdown);
	for (const changed of [
		{ status: "answered" as const },
		{ reclaimedAt: null },
		{ nativeConversationSessionId: "old" },
		{ originRuntimeSessionIncarnationId: randomUUID() },
		{ binding: { workspaceTaskId: task.taskId, taskCreatedAt: 1, conversationSessionId: task.taskId } },
	]) {
		pending.mockResolvedValueOnce([{ ...item, ...changed }]);
		expect((await get()).cards[0]?.waiting).toBeUndefined();
	}
	session.agentSessionRuntimeReclamationOutcome.failureReason = "未能确认退出";
	expect((await get()).cards[0]?.waiting).toBeUndefined();
});

it("原生提问先于回合交接时仍可查，留中、已答和不同版本分别处理", async () => {
	const { get, pending, session } = fixture();
	const item = nativeQuestion();
	session.turnOwner = "agent";
	session.userTurnKind = null;
	pending.mockResolvedValue([item]);
	expect((await get()).cards[0]?.waiting).toContain(item.questionMarkdown);
	const source = nativeItem(item, task.instanceId, Date.now());
	const ref = {
		itemId: source.itemId,
		occurrenceId: source.occurrenceId,
		kind: "hold",
		requestId: randomUUID(),
		channel: "cockpit",
	};
	const hold = cockpitEvidenceSchema.parse({
		actor: { kind: "browser", sessionId: "browser", instanceId: task.instanceId },
		question: item.questionMarkdown,
		answers: [],
		action: {
			...ref,
			expectedRevision: source.revision,
			expectedHandlingVersion: source.handlingVersion,
			revisitAt: Date.now() + 86400000,
			timeZone: "UTC",
		},
		receipt: {
			...ref,
			revision: source.revision,
			handlingVersion: "held",
			recordId: randomUUID(),
			recordedAt: Date.now(),
			result: "recorded",
			deliveryOutcome: "not_applicable",
		},
	});
	vi.spyOn(records, "readHandlingRecords").mockReturnValue([hold]);
	const held = (await get()).cards[0]?.waiting;
	expect(held).toContain("留待稍后回答");
	expect(held).toContain(item.questionMarkdown);
	hold.receipt.revision = "old";
	expect((await get()).cards[0]?.waiting).toContain("等待你回答");
	session.turnOwner = "user";
	session.userTurnKind = "question";
	pending.mockResolvedValue([{ ...item, status: "answered" }]);
	const active = (await get()).cards[0]?.waiting;
	expect(active).toContain("等待你回答问题");
	expect(active).not.toContain(item.questionMarkdown);
	pending.mockResolvedValue([{ ...item, askedAt: task.taskCreatedAt - 1 }]);
	expect((await get()).cards[0]?.waiting).toContain("具体内容未知");
});

it("同代结构化问题在被改问取代后不再当作等待", async () => {
	const { get, session } = fixture();
	session.turnOwner = "agent";
	session.userTurnKind = null;
	const owner = {
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		taskCreatedAt: task.taskCreatedAt,
		sessionId: task.taskId,
		nativeSessionId,
		incarnationId: null,
	};
	const item = questions.questionItem(
		{
			owner,
			file: taskAskFileSchema.parse({
				requestId: "issue",
				question: "封面需要覆膜吗？",
				options: [{ optionId: "first", label: "需要" }],
			}),
			askedAt: 170,
		},
		task.instanceId,
		200,
	);
	vi.spyOn(questions, "readQuestions").mockReturnValue([{ item, owner }]);
	expect((await get()).cards[0]?.waiting).toContain("封面需要覆膜吗？");
	item.historical = true;
	expect((await get()).cards[0]?.waiting).toBeUndefined();
});

it("区分收录进度与不同会话缺口，不把来源路径、原始失败文本或任意标签带入答案", async () => {
	const { get } = fixture();
	const base = {
		workspaceId: "print",
		taskId: "sample",
		reason: "/private/hidden",
		agent: "codex",
		needsRecheck: false,
	};
	await writeFile(
		recordsPaths.utteranceCoverage(root),
		JSON.stringify({
			v: 1,
			sessions: {
				a: { ...base, status: "unreadable" },
				b: { ...base, status: "not_caught_up", agent: "claude" },
				c: { ...base, status: "delivery_registry_unreadable" },
				d: { ...base, status: "collected", needsRecheck: true },
				e: { ...base, status: "unsupported_agent", agent: "/tmp/unknown" },
			},
			lastRun: { caughtUp: false, sessionsNotCaughtUp: 1, finishedAt: "2025-07-01T00:00:00Z" },
		}),
	);
	const result = await get();
	const gaps = [...result.gaps].join(" ");
	expect(gaps).toContain("Codex 任务会话（转录不可读）");
	expect(gaps).toContain("Claude Code 任务会话（尚未处理完）");
	expect(gaps).toContain("投递登记不可读");
	expect(gaps).toContain("首条输入待复查");
	expect(gaps).toContain("尚不支持收录");
	expect(gaps).toContain("驾驶舱记录补读遇到阻塞");
	expect(gaps).not.toMatch(/private|unknown|hidden/);
	expect(result.scope).not.toContain("其他机器");
});

it("同一卡片的原题面和待答问题按原字段合查，受限卡只记一次", async () => {
	const { get, selected, pending } = fixture();
	selected.prompt = "标签名用量";
	pending.mockResolvedValue([{ ...nativeQuestion(), questionMarkdown: "留白占比调成35%吗？" }]);
	const filtered = await get();
	expect(filtered.cards).toHaveLength(0);
	expect(filtered.omitted?.cards).toBe(1);
	selected.prompt = "检查样张";
	expect((await get()).cards[0]?.waiting).toContain("留白占比");
});

it("移交过的卡不作为本机证据，计入目录缺口", async () => {
	const { selected, get } = fixture();
	selected.taskPeerInstanceOwnershipTransfer = {
		role: "claimed_from_peer_instance",
		claimId: "claim-1",
		phase: "active",
		sourcePeerInstance: { persistentKanbanInstanceId: "other", displayName: "另一台" },
		sourceTask: { workspaceId: task.workspaceId, taskId: task.taskId, taskIncarnationCreatedAtEpochMs: 1 },
		claimInitiator: { initiatorKind: "unidentified_local_client" },
		lastChangedAtEpochMs: 1,
		mainSessionContinuation: "native_resume",
	};
	const found = await get();
	expect(found.cards).toHaveLength(0);
	expect(found.omitted?.cards).toBe(1);
	expect([...found.gaps].join("")).toContain("1 张涉及跨实例移交");
});

it("本机已支持的会话、未收录设备和来源不明计数进入问题与材料，空目录也能指路", async () => {
	const { get } = fixture();
	vi.spyOn(devices, "readKanbanInstanceIdentitiesForRelationPresentation").mockResolvedValue({
		localKanbanInstance: { persistentKanbanInstanceId: task.instanceId, displayName: "校样机" },
		displayNameByPersistentKanbanInstanceId: new Map([
			[task.instanceId, "校样机"],
			["peer1", "排版机"],
			["peer2", "小屏设备"],
			["peer3", "/private/sensitive"],
			["peer4", "usage limit exceeded"],
			["peer5", "peer5"],
		]),
	});
	await writeFile(
		recordsPaths.utteranceCoverage(root),
		JSON.stringify({
			v: 1,
			sessions: {
				a: {
					agent: "antigravity",
					status: "unsupported_agent",
					taskId: "sample",
					excludedCounts: { origin_unknown: 2 },
				},
				b: { agent: "codex", status: "collected", excludedCounts: { origin_unknown_before_delivery_registry: 3 } },
			},
		}),
	);
	const facts = await get();
	const pick = vi.fn(async (_catalog: string, _question: string) =>
		JSON.stringify({ answer: "没找到。建议到排版机或小屏设备的看板上查。", ids: [], quotes: [] }),
	);
	const ask = () =>
		querySource(
			new Map([[task.instanceId, async () => facts]]),
			{ instanceId: task.instanceId, inputId: "q", task, text: "哪天定的？", terms: [], pick },
			{ catalog: safeLookupCatalog, reply: safeLookupReply },
		);
	const result = await ask();
	for (const part of [pick.mock.calls[0]?.[1], result]) {
		for (const value of [
			"仅本机",
			"校样机",
			"排版机",
			"小屏设备",
			"Claude Code",
			"Codex",
			"Antigravity",
			"已支持，待重新收录",
			"5 条输入来源不明",
		])
			expect(part).toContain(value);
		expect(part).not.toMatch(/尚不支持收录|sensitive|usage limit|peer5|peer3/);
	}
	facts.cards = [];
	const empty = await ask();
	expect(empty).toContain("没查到。排版机、小屏设备");
	expect(empty).toContain("看板上查");
	expect(pick).toHaveBeenCalledOnce();
});

it("设备名称读不到也能查本机记录，不把异常或未经核实的设备名塞进缺口", async () => {
	const { get } = fixture();
	vi.spyOn(devices, "readKanbanInstanceIdentitiesForRelationPresentation").mockRejectedValue(
		new Error("/private/fixture"),
	);
	const facts = await get();
	expect(facts.cards[0]?.title).toBe("样张装订");
	expect([...facts.gaps].join("")).toContain("设备名称暂时无法核实");
	expect([...facts.gaps].join("")).not.toContain("fixture");
});
