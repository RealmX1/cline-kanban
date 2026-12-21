import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toTaskMessageCommandResult } from "../../../src/commands/task";
import { buildUnavailableTaskCreationOrigin } from "../../../src/core/task-creation-origin-contract";
import { TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../../../src/core/terminal-input-box-contention";
import {
	hasNativeAcceptanceEvidence,
	interpretTaskCreationOrigin,
	isCommandExecutionFinished,
	isSessionEndedOrBroken,
	parseExpectedModelRegistrations,
	parsePendingPublicationRefs,
	redactDeliverySourceCarryingQuotaInformation,
	resolveCreationModelRequest,
	toObservedDelivery,
} from "../../../src/dispatched-work-monitoring/kanban-observation-adapter";
import { filterPendingItemsForListing } from "../../../src/dispatched-work-monitoring/monitoring-api-contract";
import {
	CLOSED_PENDING_ITEM_PROJECTION_RETENTION_MS,
	createDispatchedWorkMonitoringStore,
	getDispatchedWorkMonitoringDirectory,
	prunePendingItemsForProjection,
} from "../../../src/dispatched-work-monitoring/monitoring-store";
import { type PendingItem, pendingItemSchema } from "../../../src/dispatched-work-monitoring/pending-item";
import { reconcileFindingsIntoPendingItems } from "../../../src/dispatched-work-monitoring/reconcile-findings";
import { createEmptyScorecard } from "../../../src/dispatched-work-monitoring/scorecard";
import { createTempDir } from "../../utilities/temp-dir";
import { buildFinding, MINUTE, NOW } from "./monitoring-test-fixtures";

function buildItem(overrides: Partial<PendingItem> = {}): PendingItem {
	const { items } = reconcileFindingsIntoPendingItems({
		items: [],
		findings: [buildFinding()],
		evaluatedRules: [
			{
				ruleId: "demo_rule",
				originIncidentCode: "demo-incident",
				requiredScopes: [],
				succeeded: true,
				absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
			},
		],
		gaps: [],
		observedAt: NOW,
		instanceId: "instance-demo",
		absentTickCountByItemId: new Map(),
		createItemId: () => "item-1",
	});
	return { ...(items[0] as PendingItem), ...overrides };
}

describe("监控的存储", () => {
	const tempDirs: ReturnType<typeof createTempDir>[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			dir.cleanup();
		}
	});
	const createStore = () => {
		const dir = createTempDir("kanban-dispatched-work-monitoring-store-");
		tempDirs.push(dir);
		return {
			store: createDispatchedWorkMonitoringStore(join(dir.path, "monitoring")),
			root: join(dir.path, "monitoring"),
		};
	};

	it("测试进程里的默认存储根不在真实数据目录下", () => {
		expect(getDispatchedWorkMonitoringDirectory()).toContain("kanban-dispatched-work-monitoring-test-process-");
	});

	it("什么都没写过时读出空的条目、空的成绩单、没有心跳", async () => {
		const { store } = createStore();
		expect(await store.readPendingItems()).toEqual([]);
		expect(await store.readHeartbeat()).toBeNull();
		expect(await store.readScorecard(NOW)).toEqual(createEmptyScorecard(NOW));
	});

	it("条目、成绩单、心跳写下去再读回来一致；文件只有本人可读写；内容是带版本号的纯文本", async () => {
		const { store, root } = createStore();
		const item = buildItem();
		await store.writePendingItems([item]);
		const scorecard = createEmptyScorecard(NOW);
		scorecard.ticks.completedCount = 3;
		await store.writeScorecard(scorecard);
		const heartbeat = {
			formatVersion: 1 as const,
			runtimeProcessInstanceId: "runtime-a",
			loopStartedAt: NOW,
			lastTickAt: NOW + MINUTE,
			tickIntervalMs: MINUTE,
			gracefullyStoppedAt: null,
			unreportedBlindSince: null,
		};
		await store.writeHeartbeat(heartbeat);

		expect(await store.readPendingItems()).toEqual([item]);
		expect(await store.readScorecard(NOW)).toEqual(scorecard);
		expect(await store.readHeartbeat()).toEqual(heartbeat);
		for (const name of ["pending-items.json", "scorecard.json", "heartbeat.json"]) {
			expect(statSync(join(root, name)).mode & 0o777).toBe(0o600);
		}
		const onDisk = JSON.parse(readFileSync(join(root, "pending-items.json"), "utf8"));
		expect(onDisk.formatVersion).toBe(1);
		expect(pendingItemSchema.parse(onDisk.items[0])).toEqual(item);
	});

	it("事件只追加，按月分文件；超过保留期的月份文件被清掉", async () => {
		const { store, root } = createStore();
		const old = Date.UTC(2029, 0, 15);
		await store.appendEvents([{ type: "reported", itemId: "a" }], old);
		await store.appendEvents([{ type: "reported", itemId: "b" }], NOW);
		await store.appendEvents([{ type: "closed", itemId: "b" }], NOW + MINUTE);
		const eventDirectory = join(root, "pending-item-events");
		expect(readdirSync(eventDirectory).sort()).toEqual(["2029-01.jsonl", "2031-03.jsonl"]);
		expect(readFileSync(join(eventDirectory, "2031-03.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
		await store.pruneExpiredEventLogs(NOW);
		expect(readdirSync(eventDirectory)).toEqual(["2031-03.jsonl"]);
	});

	it("坏掉的心跳文件按没有心跳处理，不抛错", async () => {
		const { store, root } = createStore();
		await store.writeHeartbeat({ nonsense: true } as never);
		expect(await store.readHeartbeat()).toBeNull();
		writeFileSync(join(root, "heartbeat.json"), "{ 写到一半");
		expect(await store.readHeartbeat()).toBeNull();
	});

	it("条目或成绩单文件内容坏了：写者把原件改名留存、按空的开始，并留下通知；之后能正常写回", async () => {
		const { store, root } = createStore();
		await store.writePendingItems([buildItem()]);
		await store.writeScorecard(createEmptyScorecard(NOW));
		writeFileSync(join(root, "pending-items.json"), "{ 写到一半");
		writeFileSync(join(root, "scorecard.json"), JSON.stringify({ formatVersion: 999 }));
		expect(await store.readPendingItems()).toEqual([]);
		expect((await store.readScorecard(NOW + MINUTE)).since).toBe(NOW + MINUTE);
		const notices = store.takeUnreadableFileNotices();
		expect(notices.map((notice) => notice.file).sort()).toEqual(["pending-items.json", "scorecard.json"]);
		for (const notice of notices) {
			expect(notice.preservedAs).not.toBeNull();
			expect(readdirSync(root)).toContain(notice.preservedAs);
		}
		expect(store.takeUnreadableFileNotices()).toEqual([]);
		await store.writePendingItems([buildItem()]);
		expect(await store.readPendingItems()).toHaveLength(1);
	});

	it("不是写者的读取方读到坏文件只报错，不改名", async () => {
		const { store, root } = createStore();
		await store.writePendingItems([buildItem()]);
		writeFileSync(join(root, "pending-items.json"), "{ 写到一半");
		await expect(store.readPendingItems({ asNonWriter: true })).rejects.toThrow("内容坏了");
		expect(readdirSync(root)).toContain("pending-items.json");
		expect(store.takeUnreadableFileNotices()).toEqual([]);
	});

	it("投影有上限：关闭超过保留期的条目移出投影，没关闭的永远保留", () => {
		const open = buildItem({ id: "open" });
		const closedRecently = buildItem({
			id: "recent",
			status: "closed",
			closure: { closedAt: NOW - MINUTE, basis: "condition_cleared", judgedBy: "rule_engine", note: null },
		});
		const closedLongAgo = buildItem({
			id: "old",
			status: "closed",
			closure: {
				closedAt: NOW - CLOSED_PENDING_ITEM_PROJECTION_RETENTION_MS - MINUTE,
				basis: "condition_cleared",
				judgedBy: "rule_engine",
				note: null,
			},
		});
		expect(prunePendingItemsForProjection([open, closedRecently, closedLongAgo], NOW).map((item) => item.id)).toEqual(
			["open", "recent"],
		);
	});
});

describe("列出条目", () => {
	it("默认只列没关闭的，最近发现的在前；可按规则、项目、卡筛选", () => {
		const items = [
			buildItem({ id: "a", detectedAt: NOW }),
			buildItem({ id: "b", detectedAt: NOW + MINUTE }),
			buildItem({
				id: "c",
				status: "closed",
				closure: { closedAt: NOW, basis: "false_alarm", judgedBy: "human", note: null },
			}),
			buildItem({ id: "d", subject: { ...buildItem().subject, taskId: "card9" } }),
		];
		expect(filterPendingItemsForListing(items, {}).items.map((item) => item.id)).toEqual(["b", "a", "d"]);
		expect(filterPendingItemsForListing(items, { status: "closed" }).items.map((item) => item.id)).toEqual(["c"]);
		expect(
			filterPendingItemsForListing(items, { status: "all", taskId: "card9" }).items.map((item) => item.id),
		).toEqual(["d"]);
		expect(filterPendingItemsForListing(items, { ruleId: "no_such_rule" })).toEqual({ items: [], totalCount: 0 });
		expect(filterPendingItemsForListing(items, { limit: 1 })).toMatchObject({ totalCount: 3, items: [{ id: "b" }] });
	});
});

describe("约定模型登记的解析", () => {
	const output = [
		"kanban.dispatchedworkmonitoring.orch1.creatortask instance-demo/demo-workspace/orch1@1700000000000",
		"kanban.dispatchedworkmonitoring.orch1.expectedmodel claude:vendor-flagship-9-2",
		"kanban.dispatchedworkmonitoring.orch1.expectedmodel codex:vendor-coder-7",
		"kanban.dispatchedworkmonitoring.other.creatortask another-instance/demo-workspace/orch2@1700000000001",
		"kanban.dispatchedworkmonitoring.other.expectedmodel claude:vendor-flagship-9-2",
		"kanban.dispatchedworkmonitoring.broken.creatortask not-a-valid-identity",
		"kanban.dispatchedworkmonitoring.broken.expectedmodel claude:vendor-flagship-9-2",
		"kanban.dispatchedworkmonitoring.nomodel.creatortask instance-demo/demo-workspace/orch3@1700000000002",
		"kanban.dispatchedworkmonitoring.agentonly.creatortask instance-demo/demo-workspace/orch4@1700000000003",
		"kanban.dispatchedworkmonitoring.agentonly.expectedagent codex",
		"kanban.dispatchedworkmonitoring.agentonly.expectedagent codex",
		"kanban.dispatchedworkmonitoring.agentonly.expectedagent gemini",
		"",
	].join("\n");

	it("只认本机实例的、格式完整的登记；一个创建方可以给多种 agent 各登记一个模型", () => {
		expect(parseExpectedModelRegistrations(output, "instance-demo")).toEqual([
			{
				creatorWorkspaceId: "demo-workspace",
				creatorTaskId: "orch1",
				creatorTaskCreatedAt: 1700000000000,
				expectedModelByAgentId: { claude: "vendor-flagship-9-2", codex: "vendor-coder-7" },
				expectedAgentIds: [],
			},
			{
				// 只登记了约定的 agent、没登记模型的小节也算登记；重复的值只留一个。
				creatorWorkspaceId: "demo-workspace",
				creatorTaskId: "orch4",
				creatorTaskCreatedAt: 1700000000003,
				expectedModelByAgentId: {},
				expectedAgentIds: ["codex", "gemini"],
			},
		]);
	});

	it("本机实例标识读不到时一条都不认", () => {
		expect(parseExpectedModelRegistrations(output, null)).toEqual([]);
	});
});

describe("约定登记：agent 标识不分大小写", () => {
	it("登记时写成大写开头的照样认，和看板里小写的 agent 标识对得上", () => {
		const output = [
			"kanban.dispatchedworkmonitoring.orch1.creatortask instance-demo/demo-workspace/orch1@1700000000000",
			"kanban.dispatchedworkmonitoring.orch1.expectedmodel Claude:vendor-flagship-9-2",
			"kanban.dispatchedworkmonitoring.orch1.expectedagent Codex",
			"kanban.dispatchedworkmonitoring.orch1.expectedagent  codex ",
			"",
		].join("\n");
		expect(parseExpectedModelRegistrations(output, "instance-demo")).toMatchObject([
			{ expectedModelByAgentId: { claude: "vendor-flagship-9-2" }, expectedAgentIds: ["codex"] },
		]);
	});
});

describe("创建来源的翻译", () => {
	it("关系账本读不了：读取接口不抛错、只标「不可用」——按没读成处理，不当成没有建卡记录", () => {
		expect(interpretTaskCreationOrigin(buildUnavailableTaskCreationOrigin("账本读不了"))).toEqual({
			creator: { kind: "unknown" },
			modelRequest: { state: "unknown" },
			agentExplicitlyRequested: "unknown",
			readFailed: true,
		});
	});

	it("没有建卡记录（老卡）：创建方未知，但不是没读成", () => {
		expect(
			interpretTaskCreationOrigin({
				...buildUnavailableTaskCreationOrigin("占位"),
				recordState: "not_recorded",
				unavailableReason: null,
				notRecordedReason: "这张卡建于有记载之前",
			}),
		).toMatchObject({ creator: { kind: "unknown" }, readFailed: false });
	});
});

describe("待发布引用的解析", () => {
	it("取出 git 目录摘要、候选提交与提交时刻；不是这类引用的行和残缺的行跳过", () => {
		const digest = "d".repeat(64);
		const candidate = "c".repeat(40);
		const output = [
			`refs/kanban-pending/${"r".repeat(64)}/${digest}/${"b".repeat(40)}/${candidate} ${candidate} 1900000000`,
			`refs/kanban-pending/${"r".repeat(64)}/${digest}/offline ${candidate} 1900000000`,
			`refs/heads/main ${candidate} 1900000000`,
			"",
		].join("\n");
		expect(parsePendingPublicationRefs(output)).toEqual([
			{ gitDirectoryDigest: digest, candidateCommit: candidate, committedAt: 1900000000 * 1000 },
		]);
	});
});

describe("把看板的记录翻译成观察", () => {
	it("后台执行：只有已有最终结果的算结束；还在等机器证据的不算", () => {
		expect(isCommandExecutionFinished("agent_review_ready")).toBe(true);
		expect(isCommandExecutionFinished("agent_judgment_required")).toBe(true);
		expect(isCommandExecutionFinished("cancelled")).toBe(true);
		expect(isCommandExecutionFinished("machine_evidence_pending")).toBe(false);
		expect(isCommandExecutionFinished(null)).toBe(false);
	});

	it("用户按 Stop 之后的几种样子都算「已结束或中断」，要去查是不是用户停的", () => {
		// 轮到 agent 时按 Stop：进程可能还在，回合记成被中断。
		expect(isSessionEndedOrBroken({ liveness: "interrupted", userTurnKind: "interrupted" })).toBe(true);
		expect(isSessionEndedOrBroken({ liveness: "live", userTurnKind: "interrupted" })).toBe(true);
		expect(isSessionEndedOrBroken({ liveness: "live", userTurnKind: "error" })).toBe(true);
		// 轮到用户时按 Stop：进程退出，回合类型不变。
		expect(isSessionEndedOrBroken({ liveness: "exited", userTurnKind: "review" })).toBe(true);
		expect(isSessionEndedOrBroken({ liveness: "live", userTurnKind: "review" })).toBe(false);
	});

	it("建卡记录里的模型：显式请求的算指定过；网页建卡和从创建方会话继承的算多半指定过；默认值算没指定", () => {
		expect(resolveCreationModelRequest({ value: "vendor-flagship-9-2", source: "explicit_request" })).toEqual({
			state: "explicit",
			modelId: "vendor-flagship-9-2",
		});
		for (const source of ["unknown", "creator_session_model"]) {
			expect(resolveCreationModelRequest({ value: "vendor-flagship-9-2", source })).toEqual({
				state: "inferred",
				modelId: "vendor-flagship-9-2",
			});
		}
		for (const source of ["workspace_config_default", "built_in_default", "agent_default_configuration"]) {
			expect(resolveCreationModelRequest({ value: "vendor-flagship-9-2", source })).toEqual({
				state: "not_specified",
			});
		}
		expect(resolveCreationModelRequest({ value: "default", source: "explicit_request" })).toEqual({
			state: "not_specified",
		});
		expect(resolveCreationModelRequest({ value: null, source: "unknown" })).toEqual({ state: "not_specified" });
	});

	const ledgerRecord = (overrides: Record<string, unknown> = {}) =>
		({
			task_id: "card1",
			source: "orch1-review",
			idempotency_key: "k1",
			prompt_sha256: "digest-a",
			created_at: "2031-03-04T08:00:00.000Z",
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_status_updated_at: "2031-03-04T08:30:00.000Z",
			terminal_delivery_failure_reason: "session_ended_before_delivery",
			...overrides,
		}) as never;

	it("投递记录：目标会话取 attempt_id，旧记录回落到卡号；带上看板写下的失败说明", () => {
		expect(
			toObservedDelivery(
				"demo-workspace",
				ledgerRecord({ attempt_id: "side-1", terminal_delivery_failure_detail: " 会话在投递前结束 " }),
			),
		).toMatchObject({
			targetTaskId: "card1",
			targetConversationSessionId: "side-1",
			failureDetail: "会话在投递前结束",
			statusUpdatedAt: Date.parse("2031-03-04T08:30:00.000Z"),
		});
		expect(toObservedDelivery("demo-workspace", ledgerRecord())).toMatchObject({
			targetConversationSessionId: "card1",
			failureDetail: null,
		});
		expect(toObservedDelivery("demo-workspace", ledgerRecord({ created_at: "不是时间" }))).toBeNull();
	});

	it("投递记录：原生接受证据、迟到确认、可能被暂扣，各自如实带出来；与 message-status 的口径一致", () => {
		const inbox = {
			messageId: "00000000-0000-4000-8000-000000000001",
			nativeSessionId: "native-1",
			runtimeSessionIncarnationId: "incarnation-1",
			senderPid: 4242,
		};
		const samples = [
			ledgerRecord(),
			ledgerRecord({ claude_inbox_delivery: inbox }),
			ledgerRecord({ claude_inbox_delivery: { ...inbox, nativeEventId: "event-7" } }),
			ledgerRecord({
				codex_native_prompt_delivery_evidence: { nativeUserMessageId: "user-message-3" },
			}),
			ledgerRecord({
				terminal_delivery_status: "delivered_and_submit_confirmed",
				terminal_delivery_failure_reason: undefined,
				late_delivery_confirmation: {
					confirmed_at: "2031-03-04T08:40:00.000Z",
					previous_terminal_delivery_status: "delivery_failed",
					previous_terminal_delivery_status_updated_at: "2031-03-04T08:30:00.000Z",
				},
			}),
		];
		const observed = samples.map((record) => toObservedDelivery("demo-workspace", record));
		expect(observed.map((delivery) => delivery?.nativelyAccepted)).toEqual([false, false, true, true, false]);
		expect(observed.map((delivery) => delivery?.possiblyHeldInRecipientInbox)).toEqual([
			false,
			true,
			false,
			false,
			false,
		]);
		expect(observed.map((delivery) => delivery?.lateConfirmed)).toEqual([false, false, false, false, true]);
		for (const record of samples) {
			expect(hasNativeAcceptanceEvidence(record)).toBe(
				toTaskMessageCommandResult(record).native_acceptance !== undefined,
			);
		}
	});

	it.each([
		[undefined, "unverified"],
		[TERMINAL_INPUT_BOX_FAILURE_NOTES.unverified, "unverified"],
		[TERMINAL_INPUT_BOX_FAILURE_NOTES.draft, "draft"],
	] as const)("争用记录只有输入侧有证据才报草稿（%s）", (detail, expected) => {
		const observed = toObservedDelivery(
			"demo-workspace",
			ledgerRecord({
				terminal_delivery_failure_reason: "terminal_input_box_contended_but_unstashable",
				terminal_delivery_failure_detail: detail,
			}),
		);
		expect(observed?.inputBoxBlocker).toBe(expected);
	});

	it("投递记录：还在等对方空闲的单独标出来；看板认为可能已送达的照它的判断", () => {
		expect(
			toObservedDelivery(
				"demo-workspace",
				ledgerRecord({
					terminal_delivery_status: "accepted_pending_submit_confirmation",
					terminal_delivery_failure_reason: undefined,
					agent_idle_wait_deadline_at: "2031-03-04T09:00:00.000Z",
				}),
			),
		).toMatchObject({ status: "waiting_for_agent_idle", possiblyDelivered: false });
		expect(
			toObservedDelivery(
				"demo-workspace",
				ledgerRecord({ terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted" }),
			),
		).toMatchObject({ status: "delivery_failed", possiblyDelivered: true });
	});

	it("来源名带额度或用量信息时换成不带原文的代号；同一个来源名总是同一个代号，普通来源名原样保留", () => {
		const leaking = "watcher 剩余额度 12% 快到期";
		const redacted = redactDeliverySourceCarryingQuotaInformation(leaking);
		expect(redacted).toMatch(/^redacted-source-[0-9a-f]{8}$/u);
		expect(redacted).toBe(redactDeliverySourceCarryingQuotaInformation(leaking));
		expect(redactDeliverySourceCarryingQuotaInformation("orch1-review")).toBe("orch1-review");
		expect(toObservedDelivery("demo-workspace", ledgerRecord({ source: leaking }))?.source).toBe(redacted);
	});
});

it("巡查条目可用 --rule patrol 检索", () => {
	const item = buildItem({ source: { kind: "patrol", patrolRunId: "example" } });
	expect(filterPendingItemsForListing([item], { ruleId: "patrol" })).toMatchObject({ totalCount: 1, items: [item] });
});
