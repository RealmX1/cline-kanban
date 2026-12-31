import { getTaskWorktreePath } from "../workspace/task-worktree";
// `kanban user-intent`：用户原话索引、决定台账、卡的依据登记、改口通知巡检和提交部署前的检查。
// 记录都在本机的独立目录里（见 docs/user-utterances-and-decision-ledger.md），不经 runtime、不写看板状态；
// 读看板只经 src/user-intent-records/kanban-host-access.ts。三问答与检查都是查表，不调用模型。

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { backupStatus, formatStatus } from "../user-intent-backup/service";
import { readCockpitProgress } from "../user-intent-records/cockpit-backfill";
import {
	answerCurrentDecision,
	answerDecisionReferenceStanding,
	confirmDecisionVersion,
	DECISION_STRENGTH_LABELS,
	DECISION_STRENGTHS,
	type DecisionChangeRecordedBy,
	type DecisionLedger,
	type DecisionQuote,
	type DecisionStrength,
	type DecisionVersionView,
	findUndistilledUtterances,
	loadDecisionLedger,
	parseDecisionReference,
	proposeDecision,
	rebuildDecisionLedgerFile,
	reviseDecision,
	UserIntentRecordsError,
	withdrawDecision,
} from "../user-intent-records/decision-ledger";
import type { HostTaskCard, HostWorkspace, UserIntentHostAccess } from "../user-intent-records/host-access";
import {
	AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES,
	createKanbanHostAccess,
	utteranceDeviceScope,
} from "../user-intent-records/kanban-host-access";
import {
	closePendingItem,
	loadPendingItems,
	PENDING_ITEM_CLOSURE_BASES,
	type PendingItem,
} from "../user-intent-records/pending-items";
import { rejectFreeTextCarryingQuotaInformation } from "../user-intent-records/quota-status-talk";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	isPlainRecord,
	type RecordsStorage,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
	USER_INTENT_RECORDS_FORMAT_VERSION,
} from "../user-intent-records/records-storage";
import {
	type PatrolReport,
	patrolDecisionRevisions,
	resolveDependentCardStandings,
} from "../user-intent-records/revision-patrol";
import {
	answerDecisionChange,
	answerWhoDependsOnDecision,
	DECISION_CHANGE_ANSWER_GUIDANCE,
	DECISION_CHANGE_ANSWERS,
	declareTaskDecisionDependencies,
	describeUtteranceQuoteDependency,
	findPendingDecisionChanges,
	loadTaskDecisionDependencies,
	prepareTaskUtteranceQuoteDependencies,
} from "../user-intent-records/task-decision-dependencies";
import {
	evaluateToolCallGate,
	GATE_MODES,
	GATED_COMMAND_KINDS,
	type GatedCommandKind,
	type GateMode,
	readGateMode,
	writeGateMode,
} from "../user-intent-records/tool-call-gate";
import { pushIncludesCorrection } from "../user-intent-records/tool-call-gate-hook";
import {
	type CollectionReport,
	collectUtterances,
	DEFAULT_COLLECTION_TIME_BUDGET_MS,
	readUtteranceCoverage,
} from "../user-intent-records/utterance-collector";
import {
	countUtterancesWithheldFromOutput,
	findUtteranceByReference,
	formatUtteranceSourceQuote,
	HIDDEN_QUOTE_PLACEHOLDER,
	isUtteranceWithheldFromOutput,
	loadUtteranceIndex,
	searchUtterances,
	type UtteranceRecord,
	userWrittenWholeText,
	verifyQuoteAgainstUtterance,
} from "../user-intent-records/utterance-index";
import { createRuntimeTrpcClient, printJson, sendTaskMessageCommand, toTaskMessageCommandResult } from "./task";
import { registerBackup } from "./user-intent-backup";

const NOTIFICATION_SOURCE = "user-intent-records";
// 对方正忙时在看板队列里最多等这么久；等不到就由巡检记成没送到。
const NOTIFICATION_MAX_WAIT_FOR_AGENT_IDLE_MS = 6 * 60 * 60_000;
// 命令行有硬超时，收录的时间预算不能超过这个数；没追平就再跑一次，每次都会接着上次往下看。
const MAXIMUM_COLLECTION_TIME_BUDGET_MS = 25_000;

/**
 * 每条命令都先核对记录目录的格式版本：以后格式升级了，旧命令不能硬读硬写。
 * 会写记录的命令顺带建目录、收紧权限、写下格式版本；只读的命令（查询、只看不发的巡检）什么都不建不改，
 * 目录还不存在时照常回答「查不到」。
 */
async function openStorage(access: "read_write" | "read_only" = "read_write"): Promise<RecordsStorage> {
	const storage = createRecordsStorage(resolveUserIntentRecordsRootDirectory(process.env));
	if (access === "read_write") {
		await ensureRecordsRoot(storage);
		return storage;
	}
	const existing = await readJsonFileIfPresent(recordsPaths.formatVersion(storage.rootDirectory));
	const found = existing === null ? null : isPlainRecord(existing) ? existing.formatVersion : undefined;
	if (found !== null && found !== USER_INTENT_RECORDS_FORMAT_VERSION)
		throw new Error(
			`原话与决定的存储格式版本是 ${String(found)}，本程序只认 ${USER_INTENT_RECORDS_FORMAT_VERSION}：${storage.rootDirectory}`,
		);
	return storage;
}

async function currentReference(storage: RecordsStorage, id: string) {
	const index = await loadUtteranceIndex(storage);
	const ledger = await loadDecisionLedger(storage, index.utterances);
	const decision = ledger.decisions.find((d) => d.decisionId === id.trim());
	if (!decision) return;
	return `${decision.decisionId}@${decision.currentVersion}`;
}
function expectedChange(
	expected: string | undefined,
	operationId: string | undefined,
	utteranceId: string | undefined,
) {
	if (!expected && !operationId) return;
	if (!expected || !utteranceId || !parseDecisionReference(expected))
		throw new Error("条件修订需要完整的预期版本和原话");
	return { operationId: operationId ?? randomUUID(), expected, sourceId: utteranceId };
}
function describeNativeAcceptance(
	acceptance: ReturnType<typeof toTaskMessageCommandResult>["native_acceptance"],
): string | null {
	return acceptance ? `${acceptance.channel}#${acceptance.native_event_id}` : null;
}

function createHost(): UserIntentHostAccess {
	return createKanbanHostAccess({
		// 有没有原生接受证据，用看板消息命令自己的口径，不另写一套。
		describeNativeAcceptance: (record) =>
			describeNativeAcceptance(toTaskMessageCommandResult(record).native_acceptance),
		async queryTaskCreatorCategory(card) {
			const response = await createRuntimeTrpcClient(card.workspaceId).workUnit.getTaskCreationOrigin.query({
				taskId: card.taskId,
				taskIncarnationCreatedAtEpochMs: card.taskCreatedAt,
			});
			const origin = response.taskCreationOrigin;
			// 看板暂时答不上来的返回 null（下次再问）；它明确没有记录的算「无法判定」，不必再问。
			if (origin.recordState === "unavailable") return null;
			return origin.creator?.creatorCategory ?? "undeterminable";
		},
		async sendProgramMessage(input) {
			try {
				const result = await sendTaskMessageCommand({
					cwd: process.cwd(),
					taskId: input.taskId,
					projectPath: input.workspace.repoPath,
					prompt: input.text,
					source: NOTIFICATION_SOURCE,
					idempotencyKey: input.idempotencyKey,
					deliverWhenAgentIdle: true,
					maxWaitForAgentIdleMs: NOTIFICATION_MAX_WAIT_FOR_AGENT_IDLE_MS,
				});
				const reason = result.terminal_delivery_failure_reason;
				return {
					// 当场的结果只说明看板受理了没有；到没到由巡检之后去查。
					outcome: result.terminal_delivery_status === "delivery_failed" ? "unknown" : "still_queued",
					detail: reason ? `${result.terminal_delivery_status}（${reason}）` : result.terminal_delivery_status,
					nativeAcceptance: describeNativeAcceptance(result.native_acceptance),
				};
			} catch (error) {
				// 抛错不说明消息没进队列（可能已经登记、只是回执没读到）。按说不准报，巡检会当场去查投递记录。
				return { outcome: "unknown", detail: `看板没有回话：${toErrorMessage(error)}` };
			}
		},
	});
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface CommandOutput {
	text: string;
	json: Record<string, unknown>;
	/** 检查类命令不通过时用非零退出码。 */
	exitCode?: number;
}

async function runUserIntentCommand(options: { json?: boolean }, handler: () => Promise<CommandOutput>): Promise<void> {
	try {
		const output = await handler();
		if (options.json) printJson({ ok: true, ...output.json });
		else process.stdout.write(`${output.text}\n`);
		if (output.exitCode) process.exitCode = output.exitCode;
	} catch (error) {
		const code = error instanceof UserIntentRecordsError ? error.code : "command_failed";
		if (options.json) printJson({ ok: false, code, error: toErrorMessage(error) });
		else process.stderr.write(`没有做成（${code}）：${toErrorMessage(error)}\n`);
		process.exitCode = 1;
	}
}

/** 会落盘、以后查得出来的备注（关闭说明、改开关的原因）同样不能带额度信息。 */
function requireFreeTextWithoutQuotaInformation(text: string): void {
	const rejection = rejectFreeTextCarryingQuotaInformation(text, createHost().rejectTextCarryingQuotaInformation);
	if (rejection) throw new UserIntentRecordsError("content_rejected", rejection);
}

function collectRepeatable(value: string, previous: string[]): string[] {
	return [...previous, value];
}

function recordedByInvokingSession(): DecisionChangeRecordedBy {
	const taskId = process.env.KANBAN_TASK_ID?.trim() || null;
	const workspaceId = process.env.KANBAN_HOOK_WORKSPACE_ID?.trim() || null;
	const conversationSessionId = process.env.KANBAN_HOOK_TASK_ID?.trim() || null;
	return taskId || workspaceId || conversationSessionId ? { workspaceId, taskId, conversationSessionId } : null;
}

/** 找出命令说的是哪张卡：`--task-id` 优先，否则是发起命令的这张卡。卡号在几个项目里都有时要给 `--project-path`。 */
async function resolveTaskCard(
	host: UserIntentHostAccess,
	options: { taskId?: string; projectPath?: string },
): Promise<{ workspace: HostWorkspace; card: HostTaskCard }> {
	const taskId = options.taskId?.trim() || process.env.KANBAN_TASK_ID?.trim();
	if (!taskId) throw new UserIntentRecordsError("task_not_specified", "不知道说的是哪张卡：请给 --task-id。");
	const projectPath =
		options.projectPath?.trim() || (options.taskId ? undefined : process.env.KANBAN_PROJECT_PATH?.trim());
	const workspaces = (await host.listWorkspaces()).filter(
		(workspace) => !projectPath || workspace.repoPath === projectPath,
	);
	const matches: { workspace: HostWorkspace; card: HostTaskCard }[] = [];
	for (const workspace of workspaces)
		for (const card of await host.listTaskCards(workspace.workspaceId))
			if (card.taskId === taskId) matches.push({ workspace, card });
	const match = matches[0];
	if (!match) throw new UserIntentRecordsError("task_not_found", `看板上没有这张卡：${taskId}`);
	if (matches.length > 1)
		throw new UserIntentRecordsError("task_ambiguous", `卡号 ${taskId} 在几个项目里都有，请加 --project-path。`);
	return match;
}

function clampTimeBudget(value: string | undefined): number {
	const parsed = value === undefined ? DEFAULT_COLLECTION_TIME_BUDGET_MS : Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`--time-budget-ms 要是正数：${value}`);
	return Math.min(parsed, MAXIMUM_COLLECTION_TIME_BUDGET_MS);
}

function describeCockpitProgress(progress: Awaited<ReturnType<typeof readCockpitProgress>>) {
	if (!progress) return "驾驶舱暂无补读进度。";
	if (progress.status === "unreadable") return "驾驶舱补读进度不可读。";
	const state = {
		caught_up: "已读到当时的末尾",
		busy: "等待写锁，自动重试中",
		blocked: "补读已暂停，请核对处理库、原话目录和游标",
	}[progress.status];
	return `驾驶舱上次核对时间为 ${progress.checkedAt}，${state}。`;
}

async function readQueryScope(storage: RecordsStorage, coverage?: Awaited<ReturnType<typeof readUtteranceCoverage>>) {
	const file = coverage ?? (await readUtteranceCoverage(storage));
	const { localDevice, otherDevices } = await utteranceDeviceScope();
	const gaps = new Map<string, number>();
	let unknown = 0;
	for (const session of Object.values(file.sessions)) {
		if (session.status !== "collected" || session.needsRecheck)
			gaps.set(session.agent, (gaps.get(session.agent) ?? 0) + 1);
		unknown +=
			(session.excludedCounts?.origin_unknown ?? 0) +
			(session.excludedCounts?.origin_unknown_before_delivery_registry ?? 0);
	}
	const agents = AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES;
	const message = [
		`范围仅本机（${localDevice}），其他设备均未收录${otherDevices.length ? `（包括 ${otherDevices.join("、")}）` : ""}。`,
		`仅收看板登记或手动指定的 ${agents.join("、")} 会话。其他类型和未指定的看板外会话未收录。`,
		!file.lastRun ? "尚无收录进度。" : "",
		gaps.size ? `本机未读全的会话有 ${[...gaps].map(([agent, n]) => `${agent} ${n} 个`).join("、")}。` : "",
		unknown ? `按会话统计有 ${unknown} 条输入来源不明，可能含分叉副本，未凭这些记录认定本人输入。` : "",
	].join("");
	return {
		localDevice,
		otherDevices,
		otherDevicesIncluded: false,
		supportedAgents: agents,
		incompleteSessionsByAgent: Object.fromEntries(gaps),
		unknownSourceCount: unknown,
		message,
	};
}

function describeCollection(report: CollectionReport): string[] {
	const lines: string[] = [];
	if (!report.caughtUp)
		lines.push(
			`【没追平】还有 ${report.sessionsNotCaughtUp} 个会话这次没看到，下面的结果可能不全；再运行一次会接着看。`,
		);
	if (report.workspacesNotListed.length > 0)
		lines.push(`【有项目没读到】${report.workspacesNotListed.map((entry) => entry.workspaceId).join("、")}`);
	return lines;
}

async function collectBeforeReading(
	storage: RecordsStorage,
	host: UserIntentHostAccess,
	options: { collect?: boolean; timeBudgetMs?: string },
): Promise<CollectionReport | null> {
	if (options.collect === false) return null;
	return await collectUtterances({ storage, host, timeBudgetMs: clampTimeBudget(options.timeBudgetMs) });
}

const DEFAULT_UNDISTILLED_UTTERANCES_SHOWN = 5;

/** 查询决定的命令共用的选项：先收录一遍，结果末尾附上还没提炼的最新原话。 */
function addDecisionQueryOptions(command: Command): Command {
	return command
		.option("--no-collect", "Skip the collection pass.")
		.option("--time-budget-ms <ms>", "Collection time budget.")
		.option(
			"--undistilled-limit <n>",
			`How many of the newest not-yet-distilled utterances to append (default ${DEFAULT_UNDISTILLED_UTTERANCES_SHOWN}; 0 to omit).`,
		);
}

interface DecisionQueryOptions {
	collect?: boolean;
	timeBudgetMs?: string;
	undistilledLimit?: string;
	json?: boolean;
}

/**
 * 查询决定前先做一次增量收录，再找出还没提炼成决定的最新原话。
 * 用户刚改口、还没人登记新版本时，台账仍答「仍是当前版本」；这段是唯一的提醒。
 */
async function readDecisionQueryContext(storage: RecordsStorage, options: DecisionQueryOptions) {
	// 参数写错要报错，不能和「收录失败」混在一起被吞掉。
	if (options.collect !== false) clampTimeBudget(options.timeBudgetMs);
	let collectionFailure: string | null = null;
	const collection = await collectBeforeReading(storage, createHost(), options).catch((error: unknown) => {
		collectionFailure = toErrorMessage(error);
		return null;
	});
	const index = await loadUtteranceIndex(storage);
	const limit =
		options.undistilledLimit === undefined ? DEFAULT_UNDISTILLED_UTTERANCES_SHOWN : Number(options.undistilledLimit);
	if (!Number.isInteger(limit) || limit < 0) throw new Error("--undistilled-limit 要是不小于 0 的整数。");
	const undistilled = await findUndistilledUtterances(storage, index.utterances, limit);
	const lines: string[] = [];
	if (collection === null && options.collect !== false)
		lines.push("【注意】这次没能先收录最新的原话，下面的结果可能不含刚说的话。");
	else if (collection) lines.push(...describeCollection(collection));
	const scope = await readQueryScope(storage);
	lines.push(scope.message);
	const tail: string[] = [];
	if (undistilled.total > 0 && limit > 0)
		tail.push(
			"",
			`还没提炼成决定的原话有 ${undistilled.total} 条，最新的 ${undistilled.latest.length} 条如下。它们可能改了上面的决定，采用前先读：`,
			...undistilled.latest.map(describeUtterance),
		);
	else if (undistilled.total > 0) tail.push("", `还没提炼成决定的原话有 ${undistilled.total} 条。`);
	return {
		utterances: index.utterances,
		headLines: lines,
		tailLines: tail,
		undistilledJson: { total: undistilled.total, latest: undistilled.latest },
		// 程序调用方靠它分清「没有新原话」和「没收录成、没追平」：后两种情况下结果可能不含刚说的话。
		collectionJson: {
			scope,
			attempted: options.collect !== false,
			caughtUp: collection ? collection.caughtUp : false,
			sessionsNotCaughtUp: collection ? collection.sessionsNotCaughtUp : null,
			sessionsNotRead: collection?.notRead.length ?? null,
			workspacesNotListed: collection?.workspacesNotListed.map((entry) => entry.workspaceId) ?? null,
			failure: collectionFailure,
		},
	};
}

function describeUtterance(utterance: UtteranceRecord): string {
	const flags: string[] = [utterance.channel];
	if (utterance.selection) flags.push("选择执行计划，文字由界面生成");
	else if (utterance.kind === "option_answer") flags.push("选项作答");
	if (utterance.supersededBy) flags.push(`旧稿，已被 ${utterance.supersededBy} 替换`);
	if (utterance.kind === "plan_rejection_followup") flags.push("驳回计划时的附言");
	if (utterance.spans.some((span) => span.kind === "pasted_or_composed")) flags.push("含粘贴或拼成的片段");
	if (utterance.spans.some((span) => span.kind === "program_delivered")) flags.push("含程序投递的片段（不能引用）");
	const lines = [
		`${formatUtteranceSourceQuote(utterance, userWrittenWholeText(utterance))}`,
		`  （${flags.join("；")}）`,
	];
	if (utterance.question)
		lines.push(
			`  题面：${utterance.question.text}`,
			`  选项：${utterance.question.options.join(" / ")}`,
			`  选了：${utterance.question.selected.join(" / ") || "（没选）"}${utterance.question.note ? `；附言：${utterance.question.note}` : ""}`,
		);
	return lines.join("\n");
}

function describeVersion(version: DecisionVersionView): string[] {
	const lines = [
		`${version.reference}　状态：${version.status}（${version.statusBasis}）　分量：${DECISION_STRENGTH_LABELS[version.strength]}`,
		`  内容：${version.content}`,
	];
	for (const quote of version.quotes) {
		const kind = quote.grade === "plan_approval" ? "（执行计划按钮）" : quote.supersededBy ? "（已替换的旧稿）" : "";
		lines.push(`  引文${quote.verified ? kind : `（未核验：${quote.unverifiedReason}）`}：${quote.sourceQuote}`);
	}
	for (const confirmation of version.confirmations)
		lines.push(
			`  用户确认${confirmation.quote.verified ? "" : "（未核验）"}：${confirmation.quote.sourceQuote}${
				confirmation.sharedWithOtherDecisionCount > 0
					? `（同一句话还确认了 ${confirmation.sharedWithOtherDecisionCount} 条别的决定，不算逐条确认）`
					: ""
			}`,
		);
	return lines;
}

async function readTextOption(inline: string | undefined, filePath: string | undefined, name: string): Promise<string> {
	if (inline !== undefined && filePath !== undefined) throw new Error(`--${name} 和 --${name}-file 只能给一个。`);
	if (filePath !== undefined) return (await readFile(filePath, "utf8")).replace(/\n$/u, "");
	return inline ?? "";
}

interface QuoteOptions {
	quoteWhole: string[];
	quote: string[];
	quotesFile?: string;
	hideQuotes?: boolean;
}

/** 引文的三种给法：整条原话（`--quote-whole <出处>`）、原话里的一段（`--quote <出处>=<文字>`）、或一个 JSON 文件。 */
async function readQuotes(options: QuoteOptions, utterances: readonly UtteranceRecord[]): Promise<DecisionQuote[]> {
	const quotes: DecisionQuote[] = [];
	for (const reference of options.quoteWhole) {
		const utterance = findUtteranceByReference(utterances, reference);
		if (!utterance) throw new UserIntentRecordsError("utterance_not_in_index", `原话索引里没有这条：${reference}`);
		// 整条＝用户在这条消息里写的全部；消息里夹着的程序片段不算，带着它核不过。
		quotes.push({
			source: "utterance_index",
			utteranceId: utterance.utteranceId,
			quoteText: userWrittenWholeText(utterance),
		});
	}
	for (const entry of options.quote) {
		const separator = entry.indexOf("=");
		if (separator <= 0) throw new Error(`--quote 的写法是 <出处>=<原话里的文字>：${entry}`);
		const utterance = findUtteranceByReference(utterances, entry.slice(0, separator));
		quotes.push({
			source: "utterance_index",
			utteranceId: utterance?.utteranceId ?? entry.slice(0, separator),
			quoteText: entry.slice(separator + 1),
		});
	}
	if (options.quotesFile) {
		const parsed: unknown = JSON.parse(await readFile(options.quotesFile, "utf8"));
		if (!Array.isArray(parsed)) throw new Error("--quotes-file 要是一个数组：[{ utteranceId, quoteText }]");
		for (const entry of parsed) {
			const utteranceId = (entry as { utteranceId?: unknown }).utteranceId;
			const quoteText = (entry as { quoteText?: unknown }).quoteText;
			if (typeof utteranceId !== "string" || typeof quoteText !== "string")
				throw new Error("--quotes-file 的每一项要有 utteranceId 和 quoteText。");
			const utterance = findUtteranceByReference(utterances, utteranceId);
			quotes.push({ source: "utterance_index", utteranceId: utterance?.utteranceId ?? utteranceId, quoteText });
		}
	}
	// 隐藏的引文照常核验，只是文字不显示。
	if (options.hideQuotes) return quotes.map((quote) => ({ ...quote, hidden: true as const }));
	return quotes;
}

function parseStrength(value: string): DecisionStrength {
	if (!(DECISION_STRENGTHS as readonly string[]).includes(value))
		throw new Error(`--strength 只能是：${DECISION_STRENGTHS.join("、")}`);
	return value as DecisionStrength;
}

function describePatrol(report: PatrolReport): string[] {
	const lines: string[] = [];
	const inFlight = report.changes.filter((entry) => entry.cardStanding === "in_flight");
	if (report.changes.length === 0) lines.push("没有卡依赖已经变了的决定。");
	for (const entry of report.changes) {
		const changedTo =
			entry.change.change.kind === "superseded" ? `已被 ${entry.change.change.currentReference} 取代` : "已被撤回";
		const standing =
			entry.cardStanding === "in_flight"
				? entry.notification
					? `通知 ${entry.notification.notificationId}：${NOTIFICATION_STATE_LABELS[entry.notification.state]}（${entry.notification.detail}）`
					: "还没有通知"
				: CARD_STANDING_LABELS[entry.cardStanding];
		lines.push(`- 卡 ${entry.change.task.taskId} 依据的 ${entry.change.dependedReference} ${changedTo}；${standing}`);
	}
	if (inFlight.length > 0) lines.push("在答复之前，这些卡的提交、推送、远端交回和本机部署会被拦下。");
	if (report.gateMode !== "block") lines.push(`【注意】拦截开关现在是 ${report.gateMode}，不会真的拦。`);
	for (const problem of report.problems) lines.push(`【没查成】${problem}`);
	if (report.openPendingItems.length > 0)
		lines.push(`待处理 ${report.openPendingItems.length} 条，用 kanban user-intent pending 看。`);
	return lines;
}

const NOTIFICATION_STATE_LABELS = {
	not_sent_recipient_absent: "没发：对方会话不在",
	sent_awaiting_readback: "已发出，还没在对方会话里读到",
	read_in_recipient_session: "对方会话里读到了",
	not_delivered: "没送到",
	unknown: "未知",
} as const;

const DEPENDENT_CARD_STANDING_LABELS = {
	in_flight: "在途",
	done: "卡已结束",
	not_on_board: "卡已不在看板上",
	on_other_device: "执行在别的设备上",
	unknown: "现在的状态查不到",
} as const;

const CARD_STANDING_LABELS = {
	in_flight: "在途",
	done: "卡已结束，不通知",
	not_on_board: "卡已不在看板上，不通知",
	on_other_device: "卡的执行在别的设备上，本机拦不住",
} as const;

function describePendingItem(item: PendingItem): string[] {
	return [
		`${item.itemId}　${item.category}　${item.state}　把握：${item.confidence}　累计 ${item.occurrenceCount} 次`,
		`  ${item.summary}`,
		`  对象：${item.subject.device}${item.subject.taskId ? ` / 卡 ${item.subject.taskId}` : ""}　来源：${item.source}`,
		`  发现：${item.firstObservedAt}　最早迹象：${item.earliestSignAt ?? "未知"}`,
		`  已做处置：${item.mitigation}　下一步：${item.nextStep}`,
		`  证据：${item.evidence}`,
		...(item.closure ? [`  已关闭（${item.closure.basis}）：${item.closure.note}`] : []),
	];
}

async function patrolAfterDecisionChange(storage: RecordsStorage, host: UserIntentHostAccess): Promise<string[]> {
	try {
		return describePatrol(await patrolDecisionRevisions({ storage, host, sendNotifications: true }));
	} catch (error) {
		return [`【没查成】通知依赖这条决定的卡时出错：${toErrorMessage(error)}；请运行 kanban user-intent patrol。`];
	}
}

export function registerUserIntentCommand(program: Command): void {
	const userIntent = program
		.command("user-intent")
		.description(
			"User utterances, numbered and versioned decisions, per-task decision dependencies, and the check that runs before commit, push, publish and local deploy.",
		);

	registerBackup(userIntent);
	userIntent
		.command("collect")
		.description(
			"Collect the user's own words from the sessions Kanban knows about into the local utterance index. Runs within a time budget; rerun until caught up.",
		)
		.option("--time-budget-ms <ms>", `Time budget (max ${MAXIMUM_COLLECTION_TIME_BUDGET_MS}).`)
		.option("--transcript <path>", "Also collect this transcript file, even if Kanban never registered it.")
		// 不叫 --agent：顶层命令有一个同名的旧兼容选项，会把它吃掉，子命令永远拿不到值。
		.option("--transcript-agent <agent>", "Agent of --transcript: claude, codex or antigravity.")
		.option("--json", "Print structured output.")
		.action(
			async (rawOptions: {
				timeBudgetMs?: string;
				transcript?: string;
				transcriptAgent?: string;
				json?: boolean;
			}) => {
				const options = { ...rawOptions, agent: rawOptions.transcriptAgent };
				await runUserIntentCommand(options, async () => {
					const storage = await openStorage();
					const host = createHost();
					if (options.transcript && !options.agent)
						throw new Error("--transcript 要同时给 --transcript-agent（claude、codex 或 antigravity）。");
					let additionalSessions: Parameters<typeof collectUtterances>[0]["additionalSessions"];
					if (options.transcript && options.agent) {
						// 经宿主的读取器读：Codex 的转录可能已经压缩成 .jsonl.zst。
						const read = await host.readTranscript({
							workspaceId: null,
							kanbanSessionId: null,
							task: null,
							agent: options.agent,
							nativeSessionId: "",
							transcriptPath: options.transcript,
						});
						if (read.status !== "read")
							throw new UserIntentRecordsError("transcript_unreadable", `读不到这份转录：${read.reason}`);
						const path = read.sourcePath ?? options.transcript;
						const parsed = host.parseTranscript(options.agent, read.jsonlText, path);
						if (!parsed?.nativeSessionId)
							throw new UserIntentRecordsError(
								"transcript_not_recognized",
								"认不出这份转录：要么不是这种 agent 的转录，要么里面没写会话 ID。",
							);
						additionalSessions = [
							{
								workspaceId: null,
								kanbanSessionId: null,
								task: null,
								agent: options.agent,
								nativeSessionId: parsed.nativeSessionId,
								transcriptPath: path,
							},
						];
					}
					const report = await collectUtterances({
						storage,
						host,
						timeBudgetMs: clampTimeBudget(options.timeBudgetMs),
						additionalSessions,
					});
					return {
						json: { report },
						text: [
							...describeCollection(report),
							`看了 ${report.sessionsLookedAt} 个会话（共知道 ${report.sessionsKnown} 个）：新收 ${report.utterancesAdded} 条，重新分类 ${report.utterancesReclassified} 条，撤销 ${report.utterancesRetracted} 条。`,
							report.notRead.length > 0
								? `有 ${report.notRead.length} 个会话没读到，用 kanban user-intent coverage 看是哪些、为什么。`
								: "这次看的会话都读到了。",
						].join("\n"),
					};
				});
			},
		);

	userIntent
		.command("coverage")
		.description("Say which sessions were read, which were not, and why.")
		.option("--all", "List every unread session instead of the first 40.")
		.option("--json", "Print structured output.")
		.action(async (options: { all?: boolean; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage("read_only");
				const coverage = await readUtteranceCoverage(storage);
				const cockpit = await readCockpitProgress(storage);
				const scope = await readQueryScope(storage, coverage);
				const sessions = Object.values(coverage.sessions);
				const counts = new Map<string, number>();
				for (const session of sessions) counts.set(session.status, (counts.get(session.status) ?? 0) + 1);
				const notRead = sessions.filter((session) => session.status !== "collected" || session.needsRecheck);
				const shown = options.all ? notRead : notRead.slice(0, 40);
				return {
					json: { scope, lastRun: coverage.lastRun, cockpit, countsByStatus: Object.fromEntries(counts), notRead },
					text: [
						scope.message,
						describeCockpitProgress(cockpit),
						coverage.lastRun
							? `上次收录会话转录的时间为 ${coverage.lastRun.finishedAt}，${coverage.lastRun.caughtUp ? "已追平" : `没追平（还差 ${coverage.lastRun.sessionsNotCaughtUp} 个会话）`}`
							: "还没有收录过。",
						`会话 ${sessions.length} 个：读到 ${sessions.length - notRead.length}，没读到 ${notRead.length}。`,
						...shown.map(
							(session) =>
								`- ${session.agent}:${session.nativeSessionId}${session.taskId ? `（卡 ${session.taskId}）` : ""}：${session.reason ?? session.status}`,
						),
						...(shown.length < notRead.length
							? [`……还有 ${notRead.length - shown.length} 个，加 --all 看全部。`]
							: []),
					].join("\n"),
				};
			});
		});

	userIntent
		.command("search")
		.description("Find the user's own words, verbatim, by keyword and time. Collects recent sessions first.")
		.option(
			"--keyword <text>",
			"Text that must appear (repeatable; all must match; literal, not semantic).",
			collectRepeatable,
			[],
		)
		.option("--since <iso>", "Only utterances at or after this UTC time.")
		.option("--until <iso>", "Only utterances at or before this UTC time.")
		.option("--task-id <id>", "Only utterances said in this task's sessions.")
		.option("--native-session-id <id>", "Only utterances from this native session.")
		.option("--include-superseded", "Include replaced drafts and their replacement IDs.")
		.option("--limit <n>", "Maximum results, newest first.", "20")
		.option("--no-collect", "Skip the collection pass.")
		.option("--time-budget-ms <ms>", "Collection time budget.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				keyword: string[];
				includeSuperseded?: boolean;
				since?: string;
				until?: string;
				taskId?: string;
				nativeSessionId?: string;
				limit: string;
				collect?: boolean;
				timeBudgetMs?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
					const collection = await collectBeforeReading(storage, createHost(), options);
					const index = await loadUtteranceIndex(storage);
					const results = searchUtterances(index.utterances, {
						keywords: options.keyword,
						includeSuperseded: options.includeSuperseded,
						sinceIso: options.since,
						untilIso: options.until,
						taskId: options.taskId,
						nativeSessionId: options.nativeSessionId,
						limit: Number(options.limit) || 20,
					});
					const withheldCount = countUtterancesWithheldFromOutput(index.utterances);
					const scope = await readQueryScope(storage);
					return {
						json: {
							scope,
							caughtUp: collection?.caughtUp ?? null,
							results,
							withheldFromOutputCount: withheldCount,
						},
						text: [
							...(collection ? describeCollection(collection) : []),
							results.length === 0
								? `查不到符合条件的原话。只做逐字比对，默认隐藏已替换的旧稿。\n${scope.message}`
								: results.map(describeUtterance).join("\n\n"),
							...(withheldCount > 0
								? [`另有 ${withheldCount} 条谈到额度或用量状况的原话留在索引里，不输出。`]
								: []),
						].join("\n"),
					};
				});
			},
		);

	userIntent
		.command("verify-quote")
		.description("Check that a quote is an exact piece of one utterance in the index.")
		.requiredOption("--utterance <reference>", "The utterance: <agent>:<session>#<message>, or just the message id.")
		.option("--quote <text>", "The quoted text.")
		.option("--quote-file <path>", "File holding the quoted text.")
		.option("--no-collect", "Skip the collection pass.")
		.option("--time-budget-ms <ms>", "Collection time budget.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				utterance: string;
				quote?: string;
				quoteFile?: string;
				collect?: boolean;
				timeBudgetMs?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
					const collection = await collectBeforeReading(storage, createHost(), options);
					const index = await loadUtteranceIndex(storage);
					const quoteText = await readTextOption(options.quote, options.quoteFile, "quote");
					const utterance = findUtteranceByReference(index.utterances, options.utterance);
					const verification = verifyQuoteAgainstUtterance(utterance, quoteText);
					// 谈额度状况的原话不输出：核验结果照给，出处里不带引文的文字。
					const shownQuote =
						utterance && isUtteranceWithheldFromOutput(utterance) ? HIDDEN_QUOTE_PLACEHOLDER : quoteText;
					if (!verification.verified) {
						const scope = await readQueryScope(storage);
						return {
							json: { scope, verified: false, failure: verification.failure },
							text: [
								...(collection ? describeCollection(collection) : []),
								`核验不通过：${verification.failure}`,
								scope.message,
							].join("\n"),
							exitCode: 2,
						};
					}
					return {
						json: {
							verified: true,
							supersededBy: verification.utterance.supersededBy,
							grade: verification.grade,
							isWholeUtterance: verification.isWholeUtterance,
							sourceQuote: formatUtteranceSourceQuote(verification.utterance, shownQuote),
						},
						text: [
							`核验通过（${{ typed: "键入", pasted_or_composed: "粘贴或拼成", plan_approval: "选择执行计划，文字由界面生成", superseded: "已替换的旧稿" }[verification.grade]}；${verification.isWholeUtterance ? "整条原话" : "原话里的一段"}）`,
							formatUtteranceSourceQuote(verification.utterance, shownQuote),
							...(verification.utterance.supersededBy
								? [`已被 ${verification.utterance.supersededBy} 替换`]
								: []),
						].join("\n"),
					};
				});
			},
		);

	const decision = userIntent
		.command("decision")
		.description("Numbered, versioned decisions derived from the user's words.");

	const addProposalOptions = (command: Command) =>
		command
			.option("--content <text>", "The decision, in one or two sentences.")
			.option("--content-file <path>", "File holding the decision text.")
			.option("--content-from-quote", "Use the first quote's text as the decision text.")
			.requiredOption("--strength <strength>", `How the user said it: ${DECISION_STRENGTHS.join(" | ")}.`)
			.option("--quote-whole <reference>", "Quote a whole utterance (repeatable).", collectRepeatable, [])
			.option("--quote <reference=text>", "Quote a piece of an utterance (repeatable).", collectRepeatable, [])
			.option("--quotes-file <path>", "JSON array of { utteranceId, quoteText }.")
			.option("--hide-quotes", "Verify the quotes as usual but never display their text (shown as 引文未显示).")
			.option("--no-collect", "Skip the collection pass.")
			.option("--time-budget-ms <ms>", "Collection time budget.")
			.option("--json", "Print structured output.");

	interface ProposalOptions extends QuoteOptions {
		content?: string;
		contentFile?: string;
		contentFromQuote?: boolean;
		strength: string;
		collect?: boolean;
		timeBudgetMs?: string;
		json?: boolean;
	}

	const readProposal = async (options: ProposalOptions, storage: RecordsStorage, host: UserIntentHostAccess) => {
		const collection = await collectBeforeReading(storage, host, options);
		const index = await loadUtteranceIndex(storage);
		const quotes = await readQuotes(options, index.utterances);
		const content = options.contentFromQuote
			? (quotes[0]?.quoteText ?? "")
			: await readTextOption(options.content, options.contentFile, "content");
		return {
			collection,
			utterances: index.utterances,
			input: {
				content,
				strength: parseStrength(options.strength),
				quotes,
				recordedBy: recordedByInvokingSession(),
				rejectFreeText: (text: string) =>
					rejectFreeTextCarryingQuotaInformation(text, host.rejectTextCarryingQuotaInformation),
			},
		};
	};

	const describeNewVersion = (ledger: DecisionLedger, decisionId: string): string[] => {
		const answer = answerCurrentDecision(ledger, decisionId);
		return answer ? describeVersion(answer.current) : [];
	};

	addProposalOptions(
		decision
			.command("propose")
			.description(
				"Propose a new decision. Quotes are checked against the index; a single altered character is refused.",
			),
	).action(async (options: ProposalOptions) => {
		await runUserIntentCommand(options, async () => {
			const storage = await openStorage();
			const host = createHost();
			const proposal = await readProposal(options, storage, host);
			const reference = await proposeDecision(storage, proposal.utterances, proposal.input);
			const ledger = await loadDecisionLedger(storage, proposal.utterances);
			const current = answerCurrentDecision(ledger, reference.decisionId)?.current ?? null;
			return {
				json: {
					reference: `${reference.decisionId}@${reference.version}`,
					status: current?.status ?? null,
					version: current,
				},
				text: [
					...(proposal.collection ? describeCollection(proposal.collection) : []),
					...describeNewVersion(ledger, reference.decisionId),
				].join("\n"),
			};
		});
	});

	addProposalOptions(
		decision
			.command("revise")
			.option("--expected <reference>", "Require this current version.")
			.option("--operation-id <uuid>", "Retry an operation with --expected.")
			.description(
				"The user changed a decision or corrected its meaning: issue the next version, then notify the tasks that depend on the old one.",
			)
			.requiredOption("--decision <id>", "Decision id, e.g. D-7k2m.")
			.requiredOption(
				"--reason <reason>",
				"changed (the user changed their mind) or corrected (the earlier wording misread them).",
			),
	).action(
		async (
			options: ProposalOptions & { decision: string; reason: string; expected?: string; operationId?: string },
		) => {
			await runUserIntentCommand(options, async () => {
				if (options.reason !== "changed" && options.reason !== "corrected")
					throw new Error("--reason 只能是 changed 或 corrected。");
				const storage = await openStorage();
				const observed = options.expected ? undefined : await currentReference(storage, options.decision);
				const host = createHost();
				const proposal = await readProposal(options, storage, host);
				const reference = await reviseDecision(storage, proposal.utterances, {
					...proposal.input,
					observed,
					change: expectedChange(
						options.expected,
						options.operationId,
						proposal.input.quotes.find((q) => q.source === "utterance_index")?.utteranceId,
					),
					decisionId: options.decision.trim(),
					reason: options.reason === "changed" ? "user_changed_decision" : "user_corrected_meaning",
				});
				const ledger = await loadDecisionLedger(storage, proposal.utterances);
				const patrolLines = await patrolAfterDecisionChange(storage, host);
				return {
					json: { reference: `${reference.decisionId}@${reference.version}`, patrol: patrolLines },
					text: [
						...(proposal.collection ? describeCollection(proposal.collection) : []),
						...describeNewVersion(ledger, reference.decisionId),
						"",
						...patrolLines,
					].join("\n"),
				};
			});
		},
	);

	decision
		.command("confirm")
		.description(
			"Record where the user confirmed the current version. The question or the agent message they answered must contain the full reference.",
		)
		.requiredOption("--reference <reference>", "Full reference, e.g. D-7k2m@2.")
		.requiredOption("--utterance <reference>", "The user's confirming utterance.")
		.option("--quote <text>", "The confirming words; defaults to the whole utterance.")
		.option("--no-collect", "Skip the collection pass.")
		.option("--time-budget-ms <ms>", "Collection time budget.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				reference: string;
				utterance: string;
				quote?: string;
				collect?: boolean;
				timeBudgetMs?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					const reference = parseDecisionReference(options.reference);
					if (!reference) throw new Error("引用要写全，形如 D-7k2m@2。");
					const storage = await openStorage();
					const host = createHost();
					const collection = await collectBeforeReading(storage, host, options);
					const index = await loadUtteranceIndex(storage);
					const utterance = findUtteranceByReference(index.utterances, options.utterance);
					if (!utterance)
						throw new UserIntentRecordsError(
							"utterance_not_in_index",
							`原话索引里没有这条：${options.utterance}`,
						);
					// 用户打字回的话确认的是什么，由程序到转录里找它回答的那条 agent 消息，不听调用方转述。
					let repliedToAssistantMessage: { messageId: string; text: string } | null = null;
					if (utterance.kind !== "option_answer") {
						if (utterance.agent === "browser")
							throw new UserIntentRecordsError(
								"browser_confirmation_unavailable",
								"浏览器输入没有原生对话中的上一条提问，不能用作该项确认。",
							);
						// 经宿主的读取器读（Codex 的转录可能已压缩或搬走）。读不到要明说，不能报成「那条消息里没有这个引用」。
						const read = await host.readTranscript(
							{
								workspaceId: utterance.kanbanTask?.workspaceId ?? null,
								kanbanSessionId: utterance.kanbanTask?.conversationSessionId ?? null,
								task: null,
								agent: utterance.agent,
								nativeSessionId: utterance.nativeSessionId,
								transcriptPath: utterance.transcript.path,
							},
							true,
						);
						if (read.status !== "read")
							throw new UserIntentRecordsError(
								"transcript_unreadable",
								`读不到这句话所在的转录（${read.reason}），没法核对它回答的是哪条消息。`,
							);
						repliedToAssistantMessage = host.findAssistantTextBeforeUserMessage(
							utterance.agent,
							read.jsonlText,
							utterance.transcript.path,
							utterance.messageId,
						);
					}
					await confirmDecisionVersion(storage, index.utterances, {
						reference,
						utteranceId: utterance.utteranceId,
						quoteText: options.quote ?? userWrittenWholeText(utterance),
						rejectFreeText: host.rejectTextCarryingQuotaInformation,
						repliedToAssistantMessage,
						recordedBy: recordedByInvokingSession(),
					});
					const ledger = await loadDecisionLedger(storage, index.utterances);
					return {
						json: {
							reference: options.reference,
							version: answerCurrentDecision(ledger, reference.decisionId)?.current,
						},
						text: [
							...(collection ? describeCollection(collection) : []),
							...describeNewVersion(ledger, reference.decisionId),
						].join("\n"),
					};
				});
			},
		);

	decision
		.command("withdraw")
		.option("--expected <reference>", "Require this current version.")
		.option("--operation-id <uuid>", "Retry an operation with --expected.")
		.description(
			"The user withdrew a decision. Needs the words they withdrew it with; then notifies the tasks that depend on it.",
		)
		.requiredOption("--decision <id>", "Decision id.")
		.requiredOption("--utterance <reference>", "The user's withdrawing utterance.")
		.option("--quote <text>", "The withdrawing words; defaults to the whole utterance.")
		.option("--no-collect", "Skip the collection pass.")
		.option("--time-budget-ms <ms>", "Collection time budget.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				decision: string;
				expected?: string;
				operationId?: string;
				utterance: string;
				quote?: string;
				collect?: boolean;
				timeBudgetMs?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					const storage = await openStorage();
					const observed = options.expected ? undefined : await currentReference(storage, options.decision);
					const host = createHost();
					const collection = await collectBeforeReading(storage, host, options);
					const index = await loadUtteranceIndex(storage);
					const utterance = findUtteranceByReference(index.utterances, options.utterance);
					if (!utterance)
						throw new UserIntentRecordsError(
							"utterance_not_in_index",
							`原话索引里没有这条：${options.utterance}`,
						);
					await withdrawDecision(storage, index.utterances, {
						observed,
						change: expectedChange(options.expected, options.operationId, utterance.utteranceId),
						decisionId: options.decision.trim(),
						utteranceId: utterance.utteranceId,
						quoteText: options.quote ?? userWrittenWholeText(utterance),
						rejectFreeText: host.rejectTextCarryingQuotaInformation,
						recordedBy: recordedByInvokingSession(),
					});
					const patrolLines = await patrolAfterDecisionChange(storage, host);
					return {
						json: { decisionId: options.decision.trim(), withdrawn: true, patrol: patrolLines },
						text: [
							...(collection ? describeCollection(collection) : []),
							`${options.decision.trim()} 已撤回。`,
							"",
							...patrolLines,
						].join("\n"),
					};
				});
			},
		);

	addDecisionQueryOptions(decision.command("standing"))
		.description(
			"Does this reference still stand? Answers: current, superseded (and by what), withdrawn, or no such decision.",
		)
		.argument("<reference>", "Full reference, e.g. D-7k2m@2.")
		.option("--json", "Print structured output.")
		.action(async (reference: string, options: DecisionQueryOptions) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
				const context = await readDecisionQueryContext(storage, options);
				const ledger = await loadDecisionLedger(storage, context.utterances);
				const standing = answerDecisionReferenceStanding(ledger, reference);
				const text =
					standing.answer === "仍是当前版本"
						? `${standing.reference}：仍是当前版本（状态：${standing.status}）`
						: standing.answer === "已被取代"
							? `${standing.reference}：已被 ${standing.currentReference} 取代`
							: standing.answer === "已撤回"
								? `${standing.reference}：已撤回`
								: `查不到：${standing.detail}`;
				return {
					json: { standing, undistilledUtterances: context.undistilledJson, collection: context.collectionJson },
					text: [...context.headLines, text, ...context.tailLines].join("\n"),
				};
			});
		});

	addDecisionQueryOptions(decision.command("show"))
		.description("Show a decision: current text, status, the user's words it rests on and where they were said.")
		.argument("<id>", "Decision id, e.g. D-7k2m.")
		.option("--history", "Also show earlier versions.")
		.option("--json", "Print structured output.")
		.action(async (id: string, options: DecisionQueryOptions & { history?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
				const context = await readDecisionQueryContext(storage, options);
				const ledger = await loadDecisionLedger(storage, context.utterances);
				const decisionId = parseDecisionReference(id)?.decisionId ?? id.trim();
				const answer = answerCurrentDecision(ledger, decisionId);
				if (!answer)
					return {
						json: {
							found: false,
							undistilledUtterances: context.undistilledJson,
							collection: context.collectionJson,
						},
						text: [...context.headLines, `查不到：没有编号 ${decisionId}。`, ...context.tailLines].join("\n"),
						exitCode: 2,
					};
				const versions = options.history ? [...answer.decision.versions].reverse() : [answer.current];
				return {
					json: {
						found: true,
						decision: answer.decision,
						undistilledUtterances: context.undistilledJson,
						collection: context.collectionJson,
					},
					text: [
						...context.headLines,
						...(answer.decision.withdrawal
							? [`${decisionId} 已撤回：${answer.decision.withdrawal.quote.sourceQuote}`]
							: []),
						...versions.flatMap(describeVersion),
						...context.tailLines,
					].join("\n"),
				};
			});
		});

	addDecisionQueryOptions(decision.command("list"))
		.description("List decisions with their current version and status.")
		.option("--status <status>", "Only this status: 未核对 | 有效 | 已被取代 | 已撤回.")
		.option("--json", "Print structured output.")
		.action(async (options: DecisionQueryOptions & { status?: string }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
				const context = await readDecisionQueryContext(storage, options);
				const ledger = await loadDecisionLedger(storage, context.utterances);
				const rows = ledger.decisions.flatMap((entry) => {
					const current = entry.versions[entry.currentVersion - 1];
					return current && (!options.status || current.status === options.status) ? [current] : [];
				});
				return {
					json: {
						decisions: rows,
						skippedChangeRecordCount: ledger.skippedChangeRecordCount,
						undistilledUtterances: context.undistilledJson,
						collection: context.collectionJson,
					},
					text: [
						...context.headLines,
						...(ledger.skippedChangeRecordCount > 0
							? [`【注意】变更记录里有 ${ledger.skippedChangeRecordCount} 行读不懂，没有算进来。`]
							: []),
						rows.length === 0
							? "没有符合条件的决定。"
							: rows
									.map(
										(row) =>
											`${row.reference}　${row.status}　${DECISION_STRENGTH_LABELS[row.strength]}　${row.content.replace(/\s+/gu, " ").slice(0, 80)}`,
									)
									.join("\n"),
						...context.tailLines,
					].join("\n"),
				};
			});
		});

	addDecisionQueryOptions(decision.command("dependents"))
		.description("Which tasks depend on this decision, and on which version.")
		.argument("<id>", "Decision id.")
		.option("--json", "Print structured output.")
		.action(async (id: string, options: DecisionQueryOptions) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage(options.collect === false ? "read_only" : "read_write");
				const context = await readDecisionQueryContext(storage, options);
				const decisionId = parseDecisionReference(id)?.decisionId ?? id.trim();
				const dependencies = await loadTaskDecisionDependencies(storage);
				const registered = answerWhoDependsOnDecision(dependencies.dependencies, decisionId);
				// 在途与否对着看板现查：登记是历史，卡可能早就结束或删掉了。
				const standings = await resolveDependentCardStandings(
					createHost(),
					registered.map((dependent) => dependent.task),
				);
				const dependents = registered.map((dependent, index) => ({
					...dependent,
					cardStanding: standings[index] ?? "unknown",
				}));
				return {
					json: {
						decisionId,
						dependents,
						undistilledUtterances: context.undistilledJson,
						collection: context.collectionJson,
					},
					text: [
						...context.headLines,
						dependents.length === 0
							? `查不到：没有卡登记过依据 ${decisionId}。`
							: dependents
									.map(
										(dependent) =>
											`卡 ${dependent.task.taskId}（项目 ${dependent.task.workspaceId}，${DEPENDENT_CARD_STANDING_LABELS[dependent.cardStanding]}）依据 ${decisionId}@${dependent.version}`,
									)
									.join("\n"),
						...context.tailLines,
					].join("\n"),
				};
			});
		});

	decision
		.command("rebuild")
		.description("Rebuild the readable ledger file from the change records and the utterance index.")
		.option("--json", "Print structured output.")
		.action(async (options: { json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage();
				const ledger = await rebuildDecisionLedgerFile(storage, (await loadUtteranceIndex(storage)).utterances);
				return {
					json: {
						decisionCount: ledger.decisions.length,
						skippedChangeRecordCount: ledger.skippedChangeRecordCount,
					},
					text: `台账已从变更记录重建：${ledger.decisions.length} 条决定${
						ledger.skippedChangeRecordCount > 0 ? `；有 ${ledger.skippedChangeRecordCount} 行变更记录读不懂` : ""
					}。`,
				};
			});
		});

	userIntent
		.command("depend")
		.description(
			"Record which decisions a task is being done under. Register before dispatching the task; references must be current.",
		)
		.option("--on <references>", "Comma-separated full references, e.g. D-7k2m@2,D-3xq8@1.")
		.option(
			"--on-utterance <reference[=text]>",
			"A requirement with no decision behind it: quote the user's words directly (whole utterance, or a piece after '='). Repeatable.",
			collectRepeatable,
			[],
		)
		.option("--hide-quotes", "Verify the quoted words as usual but never display their text.")
		.option("--task-id <id>", "The task; defaults to the invoking task.")
		.option("--project-path <path>", "The task's project, when the id alone is ambiguous.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				on?: string;
				onUtterance: string[];
				hideQuotes?: boolean;
				taskId?: string;
				projectPath?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					const storage = await openStorage();
					const host = createHost();
					const { card } = await resolveTaskCard(host, options);
					const task = { workspaceId: card.workspaceId, taskId: card.taskId, taskCreatedAt: card.taskCreatedAt };
					const references = (options.on ?? "")
						.split(",")
						.map((reference) => reference.trim())
						.filter(Boolean);
					if (references.length === 0 && options.onUtterance.length === 0)
						throw new Error("要给 --on（决定的引用）或 --on-utterance（用户原话），至少一个。");
					// 没有对应决定的要求登记成原话引文，不硬凑一条决定。先核验引文，再写任何东西。
					let quotedWords: string[] = [];
					let writeQuotedWords: () => Promise<void> = async () => {};
					if (options.onUtterance.length > 0) {
						await collectBeforeReading(storage, host, {}).catch(() => null);
						const index = await loadUtteranceIndex(storage);
						const quotes = options.onUtterance.map((entry) => {
							const separator = entry.indexOf("=");
							const reference = separator > 0 ? entry.slice(0, separator) : entry;
							const utterance = findUtteranceByReference(index.utterances, reference);
							if (!utterance)
								throw new UserIntentRecordsError("utterance_not_in_index", `原话索引里没有这条：${reference}`);
							return {
								utteranceId: utterance.utteranceId,
								quoteText: separator > 0 ? entry.slice(separator + 1) : userWrittenWholeText(utterance),
								hidden: options.hideQuotes === true,
							};
						});
						// 这里只核验，不写；决定那一半也通过之后再一起落盘，免得一半写进去、一半失败。
						const prepared = prepareTaskUtteranceQuoteDependencies(
							storage,
							index.utterances,
							task,
							quotes,
							(text) => rejectFreeTextCarryingQuotaInformation(text, host.rejectTextCarryingQuotaInformation),
						);
						quotedWords = prepared.shown;
						writeQuotedWords = prepared.write;
					}
					// 能不能当依据只看版本是不是当前的，不需要原话索引。
					const declared =
						references.length > 0
							? await declareTaskDecisionDependencies(
									storage,
									async () => await loadDecisionLedger(storage, []),
									task,
									references,
								)
							: [];
					await writeQuotedWords();
					return {
						json: { taskId: card.taskId, dependsOn: declared, dependsOnUtterances: quotedWords },
						text: [
							...(declared.length > 0
								? [
										`卡 ${card.taskId} 的依据已登记：${declared.join("、")}。这些决定出新版本或被撤回时，它的提交、推送、远端交回和本机部署会被拦下，直到它答复。`,
									]
								: []),
							...(quotedWords.length > 0
								? [
										`卡 ${card.taskId} 依据的原话已登记（原话不会变，不参与拦截）：`,
										...quotedWords.map((line) => `  ${line}`),
									]
								: []),
						].join("\n"),
					};
				});
			},
		);

	userIntent
		.command("dependencies")
		.description(
			"What a task is being done under: the decisions (and whether they still stand) and the quoted words.",
		)
		.option("--task-id <id>", "The task; defaults to the invoking task.")
		.option("--project-path <path>", "The task's project, when the id alone is ambiguous.")
		.option("--json", "Print structured output.")
		.action(async (options: { taskId?: string; projectPath?: string; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage("read_only");
				const { card } = await resolveTaskCard(createHost(), options);
				const ofThisCard = <T extends { task: { taskId: string; taskCreatedAt: number } }>(entry: T) =>
					entry.task.taskId === card.taskId && entry.task.taskCreatedAt === card.taskCreatedAt;
				const index = await loadUtteranceIndex(storage);
				const ledger = await loadDecisionLedger(storage, index.utterances);
				const loaded = await loadTaskDecisionDependencies(storage);
				const decisions = loaded.dependencies.filter(ofThisCard).map((dependency) => {
					const reference = `${dependency.decisionId}@${dependency.version}`;
					return { reference, standing: answerDecisionReferenceStanding(ledger, reference) };
				});
				const quotes = loaded.quoteDependencies
					.filter(ofThisCard)
					.map((dependency) => describeUtteranceQuoteDependency(dependency, index.utterances));
				return {
					json: { taskId: card.taskId, decisions, quotedWords: quotes },
					text:
						decisions.length === 0 && quotes.length === 0
							? `查不到：卡 ${card.taskId} 没有登记过依据。`
							: [
									...decisions.map(({ reference, standing }) =>
										standing.answer === "已被取代"
											? `${reference}：已被 ${standing.currentReference} 取代，待这张卡答复`
											: standing.answer === "已撤回"
												? `${reference}：已撤回，待这张卡答复`
												: standing.answer === "仍是当前版本"
													? `${reference}：仍是当前版本（状态：${standing.status}）`
													: `${reference}：查不到这条决定`,
									),
									...quotes.map((line) => `原话：${line}`),
								].join("\n"),
				};
			});
		});

	userIntent
		.command("answer")
		.description("答复依据变更，说明已有代码是否需要修改。")
		.requiredOption("--decision <id>", "Decision id.")
		.requiredOption(
			"--answering <state>",
			"The state you read and are answering: the new full reference (D-7k2m@3), or 'withdrawn'.",
		)
		.requiredOption("--answer <answer>", DECISION_CHANGE_ANSWER_GUIDANCE)
		.requiredOption("--explanation <text>", "说明为什么不用改代码，或准备怎么改。代答时注明代答。")
		.option("--task-id <id>", "The task; defaults to the invoking task.")
		.option("--project-path <path>", "The task's project, when the id alone is ambiguous.")
		.option("--json", "Print structured output.")
		.action(
			async (options: {
				decision: string;
				answering: string;
				answer: string;
				explanation: string;
				taskId?: string;
				projectPath?: string;
				json?: boolean;
			}) => {
				await runUserIntentCommand(options, async () => {
					if (!(DECISION_CHANGE_ANSWERS as readonly string[]).includes(options.answer))
						throw new Error(`--answer 只能是：${DECISION_CHANGE_ANSWERS.join("、")}`);
					const storage = await openStorage();
					const host = createHost();
					const { card } = await resolveTaskCard(host, options);
					const rejection = rejectFreeTextCarryingQuotaInformation(
						options.explanation,
						host.rejectTextCarryingQuotaInformation,
					);
					if (rejection) throw new UserIntentRecordsError("content_rejected", rejection);
					const result = await answerDecisionChange(storage, () => loadDecisionLedger(storage, []), {
						task: { workspaceId: card.workspaceId, taskId: card.taskId, taskCreatedAt: card.taskCreatedAt },
						decisionId: options.decision.trim(),
						answering:
							options.answering.trim() === "withdrawn"
								? { kind: "withdrawn" }
								: { kind: "version", reference: options.answering.trim() },
						answer: options.answer as (typeof DECISION_CHANGE_ANSWERS)[number],
						explanation: options.explanation,
					});
					return {
						json: { taskId: card.taskId, nowDependsOn: result.nowDependsOn },
						text: result.nowDependsOn
							? `答复已记下。卡 ${card.taskId} 现在依据 ${result.nowDependsOn}。`
							: `答复已记下。卡 ${card.taskId} 不再依据 ${options.decision.trim()}。`,
					};
				});
			},
		);

	userIntent
		.command("patrol")
		.description(
			"Find in-flight tasks that depend on a changed decision, notify them, and check the notice can be read in their session.",
		)
		.option("--dry-run", "Only look; send nothing and record nothing.")
		.option("--json", "Print structured output.")
		.action(async (options: { dryRun?: boolean; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage(options.dryRun ? "read_only" : "read_write");
				const report = await patrolDecisionRevisions({
					storage,
					host: createHost(),
					sendNotifications: !options.dryRun,
				});
				return { json: { report }, text: describePatrol(report).join("\n") };
			});
		});

	const pending = userIntent.command("pending").description("Things the patrol found that someone should see.");
	pending
		.command("list", { isDefault: true })
		.description("List open items (or all with --all).")
		.option("--all", "Include closed items.")
		.option("--json", "Print structured output.")
		.action(async (options: { all?: boolean; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const items = (await loadPendingItems(await openStorage("read_only"))).filter(
					(item) => options.all || !item.closure,
				);
				return {
					json: { items },
					text: items.length === 0 ? "没有待处理的条目。" : items.flatMap(describePendingItem).join("\n"),
				};
			});
		});
	pending
		.command("close")
		.description("Close an item, saying on what basis.")
		.requiredOption("--item <id>", "Item id, e.g. P-4k2m.")
		.requiredOption("--basis <basis>", PENDING_ITEM_CLOSURE_BASES.join(" | "))
		.requiredOption("--note <text>", "One sentence.")
		.option("--json", "Print structured output.")
		.action(async (options: { item: string; basis: string; note: string; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				if (!(PENDING_ITEM_CLOSURE_BASES as readonly string[]).includes(options.basis))
					throw new Error(`--basis 只能是：${PENDING_ITEM_CLOSURE_BASES.join("、")}`);
				const storage = await openStorage();
				requireFreeTextWithoutQuotaInformation(options.note);
				if (!(await loadPendingItems(storage)).some((item) => item.itemId === options.item && !item.closure))
					throw new UserIntentRecordsError("no_such_open_item", `没有这条未关闭的条目：${options.item}`);
				await closePendingItem(storage, {
					itemId: options.item,
					basis: options.basis as (typeof PENDING_ITEM_CLOSURE_BASES)[number],
					note: options.note,
				});
				return {
					json: { itemId: options.item, closed: true },
					text: `${options.item} 已关闭（${options.basis}）。`,
				};
			});
		});

	const gate = userIntent.command("gate").description("The check before commit, push, publish and local deploy.");
	gate
		.command("status")
		.description("Show the gate mode and the most recent verdicts.")
		.option("--limit <n>", "How many recent verdicts.", "20")
		.option("--json", "Print structured output.")
		.action(async (options: { limit: string; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage("read_only");
				const mode = await readGateMode(storage.rootDirectory);
				const read = await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory));
				const recent = read.records.slice(-(Number(options.limit) || 20));
				return {
					json: { mode, recent, unreadableLineCount: read.unreadableLineCount },
					text: [
						`拦截开关：${mode}（block 拦；record_only 只记不拦；off 不拦不记）`,
						...recent.map((record) =>
							record.recordType === "gate_mode_changed"
								? `${String(record.at)}　开关改为 ${String(record.mode)}`
								: `${String(record.at)}　卡 ${String(record.taskId)}　${String(record.commandKind)}　${String(record.outcome)}${
										record.error ? `　出错：${String(record.error)}` : ""
									}${Array.isArray(record.pendingReferences) && record.pendingReferences.length > 0 ? `　${record.pendingReferences.join("、")}` : ""}　${String(record.elapsedMs)}ms`,
						),
					].join("\n"),
				};
			});
		});
	gate
		.command("set")
		.description("Change the gate mode. The change is recorded.")
		.argument("<mode>", GATE_MODES.join(" | "))
		.requiredOption("--reason <text>", "Why.")
		.option("--json", "Print structured output.")
		.action(async (mode: string, options: { reason: string; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				if (!(GATE_MODES as readonly string[]).includes(mode)) throw new Error(`只能是：${GATE_MODES.join("、")}`);
				const storage = await openStorage();
				requireFreeTextWithoutQuotaInformation(options.reason);
				await writeGateMode(
					storage.rootDirectory,
					mode as GateMode,
					{ taskId: process.env.KANBAN_TASK_ID?.trim() || null, reason: options.reason },
					storage.now(),
				);
				return { json: { mode }, text: `拦截开关已改为 ${mode}。` };
			});
		});
	gate
		.command("check")
		.description(
			"Run the check for one task now, as the hook would before the given kind of command. Exit code 2 when blocked.",
		)
		.requiredOption("--kind <kind>", GATED_COMMAND_KINDS.join(" | "))
		.option("--task-id <id>", "The task; defaults to the invoking task.")
		.option("--project-path <path>", "The task's project, when the id alone is ambiguous.")
		.option("--json", "Print structured output.")
		.action(async (options: { kind: string; taskId?: string; projectPath?: string; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				if (!(GATED_COMMAND_KINDS as readonly string[]).includes(options.kind))
					throw new Error(`--kind 只能是：${GATED_COMMAND_KINDS.join("、")}`);
				const storage = await openStorage("read_only");
				const host = createHost();
				const taskId = options.taskId?.trim() || process.env.KANBAN_TASK_ID?.trim() || null;
				let target: ReturnType<typeof resolveTaskCard> | undefined;
				const resolveTarget = () => {
					target ??= resolveTaskCard(host, options);
					return target;
				};
				const verdict = await evaluateToolCallGate({
					rootDirectory: storage.rootDirectory,
					taskId,
					commandKind: options.kind as GatedCommandKind,
					hasCorrection:
						(options.kind === "push" || options.kind === "publish") && taskId
							? async (since) =>
									pushIncludesCorrection(
										"git push origin HEAD",
										getTaskWorktreePath((await resolveTarget()).workspace.repoPath, taskId),
										taskId,
										since,
										storage.now().getTime(),
									)
							: undefined,
					resolveTask: async () => {
						const { card } = await resolveTarget();
						return { createdAt: card.taskCreatedAt, inplace: card.inplace };
					},
					now: storage.now,
				});
				return {
					json: {
						outcome: verdict.outcome,
						pending: verdict.pending.map((p) => ({
							...p,
							change:
								p.change.kind === "superseded"
									? { kind: p.change.kind, currentReference: p.change.currentReference }
									: p.change,
						})),
						error: verdict.error,
					},
					text:
						verdict.outcome === "blocked"
							? (verdict.message ?? "被拦下。")
							: verdict.outcome === "would_block"
								? "开关是只记录：本该拦下，这次放行并记了一笔。"
								: verdict.outcome === "error_allowed"
									? `检查出错，已放行并记下：${verdict.error}`
									: "放行：这张卡没有未答复的决定变更。",
					exitCode: verdict.outcome === "blocked" ? 2 : 0,
				};
			});
		});

	userIntent
		.command("deploy-check")
		.description(
			"Before deploying this device: list every in-flight task here that still depends on a changed decision and has not answered.",
		)
		.option("--fail-when-any", "Exit with code 2 when the list is not empty.")
		.option("--json", "Print structured output.")
		.action(async (options: { failWhenAny?: boolean; json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage("read_only");
				const host = createHost();
				const ledger = await loadDecisionLedger(storage, []);
				const dependencies = await loadTaskDecisionDependencies(storage);
				const pendingChanges = findPendingDecisionChanges(ledger, dependencies.dependencies);
				const cards = new Map<string, HostTaskCard>();
				const problems: string[] = [];
				for (const workspace of await host.listWorkspaces()) {
					try {
						for (const card of await host.listTaskCards(workspace.workspaceId))
							cards.set(`${card.taskId}@${card.taskCreatedAt}`, card);
					} catch (error) {
						problems.push(`读不到项目 ${workspace.workspaceId} 的看板：${toErrorMessage(error)}`);
					}
				}
				const affected = pendingChanges.flatMap((change) => {
					const card = cards.get(`${change.task.taskId}@${change.task.taskCreatedAt}`);
					// 已结束的卡也列出来：它的提交可能已经在要部署的代码里。
					return card
						? [{ change, columnId: card.columnId, executionOnOtherDevice: card.executionOnOtherDevice }]
						: [];
				});
				return {
					json: { affected, problems },
					text: [
						...problems.map((problem) => `【没查成】${problem}`),
						affected.length === 0
							? "没有卡依赖已经变了、还没答复的决定。"
							: [
									"下面这些卡依据的决定已经变了，还没有答复。它们按旧决定做的改动可能在这次要部署的代码里：",
									...affected.map(
										({ change, columnId, executionOnOtherDevice }) =>
											`- 卡 ${change.task.taskId}（${columnId === "trash" ? "已结束" : "在途"}${executionOnOtherDevice ? "，执行在别的设备上" : ""}）：${change.dependedReference} ${
												change.change.kind === "superseded"
													? `已被 ${change.change.currentReference} 取代`
													: "已被撤回"
											}`,
									),
								].join("\n"),
					].join("\n"),
					exitCode: options.failWhenAny && (affected.length > 0 || problems.length > 0) ? 2 : 0,
				};
			});
		});

	userIntent
		.command("status")
		.description("Where the records live and whether anything in them could not be read.")
		.option("--json", "Print structured output.")
		.action(async (options: { json?: boolean }) => {
			await runUserIntentCommand(options, async () => {
				const storage = await openStorage("read_only");
				const index = await loadUtteranceIndex(storage);
				const ledger = await loadDecisionLedger(storage, index.utterances);
				const dependencies = await loadTaskDecisionDependencies(storage);
				const coverage = await readUtteranceCoverage(storage);
				const summary = {
					rootDirectory: storage.rootDirectory,
					utteranceCount: index.utterances.length,
					retractedUtteranceCount: index.retractedUtteranceIds.size,
					decisionCount: ledger.decisions.length,
					dependencyCount: dependencies.dependencies.length,
					gateMode: await readGateMode(storage.rootDirectory),
					lastCollection: coverage.lastRun,
					backup: await backupStatus(storage.rootDirectory),
					cockpit: await readCockpitProgress(storage),
					unreadable: {
						utteranceLines: index.unreadableLineCount,
						decisionChangeRecords: ledger.skippedChangeRecordCount,
						dependencyRecords: dependencies.skippedRecordCount,
					},
				};
				return {
					json: summary,
					text: [
						`记录目录：${summary.rootDirectory}`,
						`原话 ${summary.utteranceCount} 条（撤销过 ${summary.retractedUtteranceCount} 条）；决定 ${summary.decisionCount} 条；依据登记 ${summary.dependencyCount} 条；拦截开关 ${summary.gateMode}`,
						describeCockpitProgress(summary.cockpit),
						formatStatus(summary.backup),
						summary.lastCollection
							? `上次收录会话转录的时间为 ${summary.lastCollection.finishedAt}，${summary.lastCollection.caughtUp ? "已追平" : "没追平"}`
							: "还没有收录过",
						`读不懂的行：原话 ${summary.unreadable.utteranceLines}，决定变更 ${summary.unreadable.decisionChangeRecords}，依据登记 ${summary.unreadable.dependencyRecords}`,
					].join("\n"),
				};
			});
		});
}
