import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexTranscriptRecordTooLargeError } from "../../../src/agent-session-history/codex-transcript-read-source";
import type { RuntimeHookIngestRequest, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { TaskCommandExecutionRecord } from "../../../src/core/task-command-execution-contract";
import { digest } from "../../../src/self-reflection/analysis";
import * as boundaries from "../../../src/self-reflection/boundary";
import { codexBoundary, readBoundary } from "../../../src/self-reflection/boundary";
import { completionFromOutput, confirmHandback, listHandbacks } from "../../../src/self-reflection/handback";
import { ReflectionService } from "../../../src/self-reflection/service";
import { ReflectionStore } from "../../../src/self-reflection/store";
import * as commandStore from "../../../src/task-command-execution/task-command-execution-store";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";
import { pilot, prepareWorkspace, provider, scope, summary } from "./fixture";

let temp: ReturnType<typeof createTempDir>, path: string, store: ReflectionStore, s: RuntimeTaskSessionSummary;
const id = "parent",
	turn = "turn-1";
const completed = {
	operationId: "handback-1",
	taskId: "task",
	sessionId: id,
	taskTip: "b".repeat(40),
	landingStatus: "REMOTE_INTEGRATED",
	status: "COMPLETED",
};
const line = (type: string, payload: Record<string, unknown>) =>
	JSON.stringify({ type, payload, timestamp: new Date().toISOString() });
const event = (type: string, turn_id = turn) => line("event_msg", { type, turn_id });
const output = () => [
	{
		type: "input_text",
		text: `Process exited\n${JSON.stringify({ output: `Log\n${JSON.stringify(completed)}\n` })}`,
	},
];
function history() {
	return [
		line("session_meta", { id, cwd: path, source: "cli" }),
		event("task_started"),
		line("turn_context", { turn_id: turn }),
		line("response_item", { type: "function_call", name: "wait", call_id: "tool-1" }),
		line("response_item", { type: "function_call_output", call_id: "tool-1", output: output() }),
		line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] }),
		event("task_complete"),
	];
}
const guard = () => ({
	cardId: "task",
	createdAt: 1,
	cardContext: {
		column: "review",
		isShelved: false,
		isStopped: false,
		isPeerTransferBlocked: false,
		hasActiveMainSessionHandover: false,
		hasQueuedPromptDelivery: false,
		hasBackgroundAgentExecutionRequiringRetention: false,
	},
	reclamationEligibleAtEpochMs: null as number | null,
});
function setup(reply?: NonNullable<Parameters<typeof provider>[0]>["reply"]) {
	const fork = provider({ override: { pair: false }, reply });
	const candidate = guard();
	const host = {
		list: vi.fn(() => [s]),
		current: () => s,
		deadlines: async () =>
			candidate.reclamationEligibleAtEpochMs === null
				? new Map<string, number>()
				: new Map([[s.taskId, candidate.reclamationEligibleAtEpochMs]]),
		inspect: vi.fn(async () => candidate),
		provider: fork.driver,
		store: () => store,
	};
	return { service: new ReflectionService(host), host, candidate, fork };
}
const workspaces = [{ workspaceId: scope }];
function receipt(extra: Record<string, unknown> = {}) {
	const root = join(
		path,
		".git",
		"base-branch-sync",
		"durable-operations",
		String(extra.operationId ?? completed.operationId),
	);
	mkdirSync(root, { recursive: true });
	writeFileSync(
		join(root, "operation-state.json"),
		JSON.stringify({
			...completed,
			worktree: path,
			mode: "public-handback",
			publicCandidate: completed.taskTip,
			baseRef: "main",
			completedAtUtc: new Date().toISOString(),
			...extra,
		}),
	);
}
beforeEach(() => {
	temp = createTempDir("hot-reflection-");
	vi.stubEnv("HOME", temp.path);
	prepareWorkspace();
	path = realpathSync(temp.path);
	store = new ReflectionStore(scope);
	s = summary();
	s.workspacePath = path;
	const transcriptPath = join(path, "rollout-parent.jsonl");
	s.agentNativeConversationSessionIdentity = {
		nativeSessionId: id,
		sourceAgentId: "codex",
		observedAt: Date.now(),
		transcriptPath,
	};
	writeFileSync(transcriptPath, `${history().join("\n")}\n`);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	temp.cleanup();
});

describe("交回结果进入父历史", () => {
	it("同一轮压缩后的新进展可观察，不带回旧交回或悬空工具", () => {
		const rows = history();
		const marker = [
			line("compacted", { turn_id: null }),
			line("event_msg", { type: "context_compacted", turn_id: null }),
		];
		const initial = rows.slice(0, -2);
		expect(codexBoundary([...initial, ...marker, ...rows.slice(-2)], false)).toMatchObject({
			turnId: turn,
			receipt: null,
			coverage: "current",
		});
		expect(codexBoundary([...initial, ...marker, ...rows.slice(-1)], false)).toBeNull();
		expect(codexBoundary([...rows.slice(0, 4), ...marker, ...rows.slice(4)], false)).toBeNull();
		expect(codexBoundary([...rows.slice(0, 3), ...marker, ...rows.slice(3)], false)?.receipt?.result).toMatchObject(
			completed,
		);
		expect(codexBoundary([...initial, event("context_compacted", "other"), ...rows.slice(-2)], false)).toBeNull();
	});
	it("压缩前的长回合可跨尾窗核验，逾期或未写完时仍不接纳", async () => {
		const rows = history();
		const path = s.agentNativeConversationSessionIdentity?.transcriptPath;
		if (!path) throw Error("缺少转录");
		const large = line("response_item", {
			type: "message",
			role: "assistant",
			content: `工作回顾分身${"a".repeat(1200000)}`,
		});
		const text = [...rows.slice(0, 3), large, ...rows.slice(3)].join("\n");
		writeFileSync(path, `${text}\n`);
		expect(await readBoundary(s, turn)).toMatchObject({
			turnId: turn,
			truncated: false,
			receipt: { result: completed },
			influences: expect.arrayContaining(["prior_reflection"]),
		});
		expect(await readBoundary(s, turn, [], { deadline: Date.now() - 1, cold: false })).toBeNull();
		writeFileSync(path, text);
		expect(await readBoundary(s, turn)).toBeNull();
	});
	it("长回合中保留不同换行风格下的进展身份，非法 UTF-8 留缺口", async () => {
		const rows = history(),
			file = s.agentNativeConversationSessionIdentity?.transcriptPath;
		if (!file) throw Error("缺少转录");
		const large = line("response_item", { type: "message", role: "assistant", content: "a".repeat(1200000) });
		const body = [...rows.slice(0, 3), large, ...rows.slice(3)].join("\r\n");
		writeFileSync(file, `${body}\r\n`);
		expect((await readBoundary(s, turn))?.progress).toBe(codexBoundary(rows, false)?.progress);
		const bad = Buffer.from(`${body}\r\n`);
		bad[bad.indexOf("aaaaa")] = 255;
		writeFileSync(file, bad);
		expect(await readBoundary(s, turn)).toBeNull();
	});
	it("按每条原始记录计字节，恰好 8 MiB 的多字节行可读，超过一字节即拒绝", async () => {
		const file = s.agentNativeConversationSessionIdentity?.transcriptPath;
		if (!file) throw Error("缺少转录");
		const rows = history();
		const base = line("response_item", { type: "message", role: "assistant", content: "进展" });
		const large = base + " ".repeat(8 * 1024 * 1024 - Buffer.byteLength(base));
		const emit = (value: string) =>
			writeFileSync(file, [...rows.slice(0, 3), value, ...rows.slice(3), ""].join("\n"));
		emit(large);
		expect((await readBoundary(s, turn))?.turnId).toBe(turn);
		emit(`${large} `);
		await expect(readBoundary(s, turn)).rejects.toBeInstanceOf(CodexTranscriptRecordTooLargeError);
	});
	it("备用交回只提示读取长回合，不能作为精简字段的补全原件", async () => {
		receipt({ completionRoute: "independent-backup" });
		const onBackup = vi.fn();
		expect(
			await listHandbacks({
				taskId: "task",
				nativeSessionId: id,
				workspacePath: path,
				since: 0,
				until: Date.now(),
				onBackup,
			}),
		).toEqual([]);
		expect(onBackup).toHaveBeenCalledOnce();
	});
	it("交回目录枚举超过上限时，普通和备用候选都不交给消费方", async () => {
		for (let i = 0; i < 129; i++) receipt({ operationId: `backup-${i}`, completionRoute: "independent-backup" });
		const onBackup = vi.fn();
		expect(
			await listHandbacks({
				taskId: "task",
				nativeSessionId: id,
				workspacePath: path,
				since: 0,
				until: Date.now(),
				onBackup,
			}),
		).toEqual([]);
		expect(onBackup).not.toHaveBeenCalled();
	});
	it("带告警的结构化 out 允许字段完整的受限前缀，缺原件、过时、缺关键信息或跨对象拼接一律跳过", async () => {
		const text = JSON.stringify({
			...completed,
			effectiveCompletionStatus: "COMPLETED",
			trailing: "remaining",
		}).slice(0, -5);
		const wrapped = JSON.stringify({ status: 0, out: `(node:42) Warning: fixture\n${text}` });
		const result = completionFromOutput(wrapped);
		if (!result) throw Error("截断摘要未识别");
		expect(result.truncated).toBe(true);
		expect(completionFromOutput(`log: opening { aborted\n${text}`)).toMatchObject({ ...completed, truncated: true });
		const verify = () =>
			confirmHandback({
				taskId: "task",
				nativeSessionId: id,
				workspacePath: path,
				since: Date.now() - 60000,
				receipt: { result, at: Date.now() },
			});
		expect(await verify()).toBeNull();
		receipt({ completedAtUtc: new Date(Date.now() - 31000).toISOString() });
		expect(await verify()).toBeNull();
		receipt();
		expect(await verify()).toMatchObject({ candidate: completed.taskTip });
		expect(completionFromOutput(JSON.stringify({ out: text.slice(0, 60) }))).toBeNull();
		expect(
			completionFromOutput(JSON.stringify({ out: text.replace("effectiveCompletionStatus", "unknown") })),
		).toBeNull();
		expect(
			completionFromOutput(
				JSON.stringify({ out: JSON.stringify([{ ...completed, sessionId: undefined }, { sessionId: id }]) }),
			),
		).toBeNull();
	});
	it("只用唯一持久原件补齐精简显示字段，不扩展到其他会话或合并多个输出", async () => {
		receipt();
		const now = Date.now(),
			base = { taskId: "task", nativeSessionId: id, workspacePath: path, since: now - 10000 };
		const candidates = await listHandbacks({ ...base, until: now });
		expect(candidates).toHaveLength(1);
		const { taskTip, landingStatus, status } = completed;
		const raw = { status, landingStatus, taskTip };
		const json = JSON.stringify(raw);
		const partial = JSON.stringify({ ...raw, sessionId: id, effectiveCompletionStatus: status });
		const entries = Object.entries(raw);
		const full = completionFromOutput(
			`COMPLETED REMOTE_INTEGRATED ${taskTip}\n${JSON.stringify(completed)}`,
			candidates,
			now,
		);
		expect(full).toEqual(completed);
		for (const text of [
			`M src/a.ts\nM src/b.ts\nCOMPLETED REMOTE_INTEGRATED ${taskTip}`,
			`Output 0\n${entries.map(([k, v]) => `[ '${k}', '${v}' ],`).join("\n")}`,
			`status PENDING\nstatus COMPLETED\n---\nstatus COMPLETED\nlandingStatus ${landingStatus}\ntaskTip ${taskTip}`,
			json,
			JSON.stringify({ out: json }),
			JSON.stringify([0, json]),
			JSON.stringify({ status, tip: taskTip, handback: landingStatus }),
			`truncated {"field":"value"\n${json}`,
			`COMPLETED REMOTE_INTEGRATED ${taskTip}`,
			`{'status': 'COMPLETED', 'publicCandidate': '${taskTip}', 'landingStatus': 'REMOTE_INTEGRATED'}`,
			entries.map(([key, value]) => `${key} "${value}"`).join("\n"),
			entries.map(([key, value]) => `[ '${key}', '${value}' ],`).join("\n"),
			JSON.stringify([0, `: "first", ${partial.slice(1)}`]),
		]) {
			const projected = completionFromOutput(text, candidates, now);
			expect(projected, text).toMatchObject({ ...completed, projected: true });
			if (!projected) throw Error("缺少原件");
			expect(await confirmHandback({ ...base, receipt: { result: projected, at: now } })).toMatchObject({
				candidate: taskTip,
				projected: true,
			});
		}
		for (const invalid of [
			{ ...raw, taskId: "other" },
			{ ...raw, sessionId: "other" },
			{ ...raw, operationId: "unrelated" },
			{ ...raw, publicCandidate: "e".repeat(40) },
			{ ...raw, status: "PENDING" },
			{ ...raw, effectiveCompletionStatus: "HISTORICAL_CANDIDATE_COMPLETED" },
			{ ...raw, landingStatus: "ABSORBED_ONLY" },
			{ taskTip, status },
			{ ...raw, currentOneWayGoalCompleted: true },
		])
			expect(completionFromOutput(JSON.stringify(invalid), candidates, now)).toBeNull();
		expect(completionFromOutput(json, candidates, now + 31000)).toBeNull();
		expect(completionFromOutput(json, [...candidates, ...candidates], now)).toBeNull();
		expect(
			completionFromOutput(JSON.stringify([{ status, landingStatus }, { taskTip }]), candidates, now),
		).toBeNull();
		expect(
			completionFromOutput(
				`status COMPLETED\n---\nlandingStatus REMOTE_INTEGRATED\ntaskTip ${taskTip}`,
				candidates,
				now,
			),
		).toBeNull();
	});
	it("只认同一完整主回合已配对的工具返回，接受 wait 包装，拒绝提示文本、截断和压缩替换", () => {
		const records = history();
		expect(codexBoundary(records, false)?.receipt?.result).toMatchObject(completed);
		expect(codexBoundary(records.slice(0, -1), false)).toBeNull();
		expect(
			codexBoundary(
				records.filter((r) => !r.includes('"name":"wait"')),
				true,
			),
		).toBeNull();
		expect(codexBoundary([...records, line("compacted", {})], false)).toBeNull();
		expect(codexBoundary([...records, event("thread_rolled_back")], false)).toBeNull();
		const fake = line("response_item", { type: "message", role: "user", content: output() });
		const fromUser = codexBoundary([...records.slice(0, 3), fake, ...records.slice(-2)], false);
		expect(fromUser?.receipt).toBeNull();
		expect(completionFromOutput(JSON.stringify({ ...completed, operationId: "../../example" }))).toBeNull();
		expect(
			completionFromOutput(
				JSON.stringify({ ...completed, effectiveCompletionStatus: "HISTORICAL_CANDIDATE_COMPLETED" }),
			),
		).toBeNull();
		expect(completionFromOutput(JSON.stringify(completed).slice(0, -1))).toBeNull();
	});
	it("所属执行通知还需核对原件、工作树实体、原会话、已接受的完整文本和撤销事实", async () => {
		const text = `【所属执行后台事件：交回】\n${JSON.stringify(completed)}`;
		const records = history();
		const message = line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
		const boundary = codexBoundary([...records.slice(0, 3), message, ...records.slice(-2)], false);
		if (!boundary?.receipt) throw Error("缺少通知");
		const owner = { workspaceId: scope, taskCreatedAt: 1, sessionId: s.taskId, incarnation: "runtime" };
		const input = {
			taskId: "task",
			nativeSessionId: id,
			workspacePath: path,
			since: Date.now() - 10000,
			owner,
			receipt: boundary.receipt,
		};
		receipt();
		const read = vi.spyOn(commandStore, "readTaskCommandExecutions").mockResolvedValue([]);
		expect(await confirmHandback(input)).toBeNull();
		const meta = statSync(path);
		const record = {
			workspaceId: scope,
			taskId: "task",
			taskIncarnationCreatedAtEpochMs: 1,
			originatingConversationSessionId: s.taskId,
			originatingNativeSessionId: id,
			originatingRuntimeSessionIncarnationId: owner.incarnation,
			revokedAtEpochMs: null,
			worktreeIdentity: { realPath: path, device: meta.dev, inode: meta.ino, createdAtEpochMs: meta.birthtimeMs },
			revocationFile: join(path, "revoked"),
			specification: {},
			businessDisposition: "agent_review_ready",
			resultDelivery: { text, textSha256: digest(text), state: "native_accepted" },
		} as TaskCommandExecutionRecord;
		read.mockResolvedValueOnce([
			{ ...record, originatingRuntimeSessionIncarnationId: "previous", requiresOriginatingSessionBinding: false },
		]);
		expect(await confirmHandback(input)).toMatchObject({ candidate: completed.taskTip });
		read.mockResolvedValueOnce([
			{ ...record, originatingRuntimeSessionIncarnationId: "previous", requiresOriginatingSessionBinding: true },
		]);
		expect(await confirmHandback(input)).toBeNull();
		read.mockResolvedValue([record]);
		expect(await confirmHandback(input)).toMatchObject({ candidate: completed.taskTip });
		for (const changed of [
			{ worktreeIdentity: { ...record.worktreeIdentity, inode: meta.ino + 1 } },
			{ originatingNativeSessionId: "other" },
			{ revokedAtEpochMs: Date.now() },
			{ resultDelivery: { ...record.resultDelivery, text: `${text}x` } },
			{ resultDelivery: { ...record.resultDelivery, state: "submission_unknown" } },
		]) {
			read.mockResolvedValueOnce([{ ...record, ...changed } as TaskCommandExecutionRecord]);
			expect(await confirmHandback(input)).toBeNull();
		}
		writeFileSync(record.revocationFile, "revoked");
		expect(await confirmHandback(input)).toBeNull();
	});
	it("失败的历史轮不能作来源，也不会屏蔽之后新完成的回合", () => {
		const failed = [
			...history().slice(0, -1),
			line("event_msg", { type: "task_complete", turn_id: turn, error: "failed" }),
		];
		expect(codexBoundary(failed, false)).toBeNull();
		expect(codexBoundary([...failed, event("task_started", "fresh")], false, "fresh")).toBeNull();
		const fresh = history()
			.slice(1)
			.map((x) => x.replaceAll(turn, "fresh"));
		expect(codexBoundary([...failed, ...fresh], false)?.turnId).toBe("fresh");
		const stale = history().filter((x) => !x.includes('"name":"wait"'));
		expect(codexBoundary([...stale, ...fresh], false)).toMatchObject({ turnId: "fresh", truncated: true });
		expect(codexBoundary([...fresh, ...stale], false)).toBeNull();
	});
	it("只拿到上一轮时保留覆盖说明，在途工具有独立进展", () => {
		const started = [...history(), event("task_started", "current")];
		expect(codexBoundary(started, false, "current")).toMatchObject({ turnId: turn, coverage: "previous_complete" });
		expect(codexBoundary(started, false, "unrelated")).toBeNull();
		const pending = [...started, line("response_item", { type: "function_call", call_id: "next" })];
		expect(codexBoundary(pending, false, "current")).toMatchObject({
			turnId: "current",
			pendingTools: 1,
			receipt: null,
		});
	});
	it("同时核对受管原件和可见结果，拒绝仅吸收、旧候选、错任务、待验证和被替换的回执", async () => {
		const check = () =>
			confirmHandback({
				taskId: "task",
				nativeSessionId: id,
				workspacePath: path,
				since: Date.now() - 10000,
				receipt: { result: completed, at: Date.now() },
			});
		expect(await check()).toBeNull();
		for (const delta of [
			{ status: "PENDING" },
			{ landingStatus: "ABSORBED_ONLY" },
			{ sessionId: "other" },
			{ taskTip: "f".repeat(40) },
			{ mode: "one-way" },
			{ taskId: "old" },
			{ completedAtUtc: new Date(100).toISOString() },
		]) {
			receipt(delta);
			expect(await check()).toBeNull();
		}
		receipt();
		expect(await check()).toEqual({ operationId: completed.operationId, candidate: completed.taskTip, base: "main" });
	});
});

describe("反思入口", () => {
	it.each(["header", "body"])("超大 %s 直接记录单条超限，不算边界缺失或反复取证", async (kind) => {
		const { service, fork } = setup();
		const reads = vi.spyOn(boundaries, "readBoundary");
		store.configure(0, pilot, Date.now() - 10000);
		const rows = history();
		const index = kind === "header" ? 0 : 3;
		rows[index] += " ".repeat((kind === "header" ? 9 : 17) * 1024 * 1024);
		writeFileSync(join(path, "rollout-parent.jsonl"), `${rows.join("\n")}\n`);
		await service.sweep(workspaces);
		receipt({
			completedAtUtc: new Date(s.lastAgentConversationUserHandoffObservation?.observedAtMs ?? 0).toISOString(),
		});
		await service.sweep(workspaces);
		await service.drain();
		expect(reads).toHaveBeenCalledTimes(1);
		expect(fork.opened()).toBe(0);
		expect(store.status()).toMatchObject({
			observations: 1,
			reports: 0,
			chargedCalls: 0,
			paused: [],
			recent: [{ status: "skipped", reason: "history_record_too_large", triggers: ["before_cold", "handback"] }],
		});
	});
	it("同一交棒后来出现第二个候选时，临冷缺口不并入第一个候选", async () => {
		const { service } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.sessionTransport = "codex_app_server_subprocess";
		const cold = s.lastAgentConversationPromptCacheReferenceObservation;
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		receipt();
		await service.sweep(workspaces);
		expect(store.status().observations).toBe(1);
		receipt({ operationId: "handback-2", publicCandidate: "c".repeat(40), taskTip: "c".repeat(40) });
		s.lastAgentConversationPromptCacheReferenceObservation = cold;
		await service.sweep(workspaces);
		expect(store.status().recent.map((r) => r.triggers)).toEqual([["before_cold"], ["handback"], ["handback"]]);
	});
	it("同一原生对话交棒的临冷与迟到交回只记一次，未验证的备用交回不计入", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.sessionTransport = "codex_app_server_subprocess";
		receipt({ completionRoute: "independent-backup" });
		await service.sweep(workspaces);
		expect(store.status().recent[0].triggers).toEqual(["before_cold"]);
		receipt();
		await service.sweep(workspaces);
		await service.sweep(workspaces);
		expect(store.status()).toMatchObject({
			observations: 1,
			chargedCalls: 0,
			recent: [{ reason: "native_chat_unavailable", triggers: ["before_cold", "handback"] }],
		});
		expect(fork.opened()).toBe(0);
	});
	it.each(["native", "invisible", "incomplete"])("%s 只凭同候选、义务清零的独立备用回执记录交回缺口", async (kind) => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		if (kind === "native") s.sessionTransport = "codex_app_server_subprocess";
		else {
			const rows = history().filter((row) => !row.includes("function_call"));
			if (kind === "incomplete") rows.pop();
			writeFileSync(join(path, "rollout-parent.jsonl"), `${rows.join("\n")}\n`);
		}
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		const root = join(
			path,
			".git",
			"base-branch-sync",
			"durable-operations",
			completed.operationId,
			"derived-backup-completions",
		);
		mkdirSync(root, { recursive: true });
		const data = JSON.stringify({
			...completed,
			recordedTaskTip: completed.taskTip,
			effectiveCompletionStatus: "COMPLETED",
			pendingObligations: [],
		});
		const file = join(root, `${digest(data)}.json`);
		writeFileSync(file, data);
		const backup = { completionRoute: "independent-backup", landedTaskTip: completed.taskTip };
		receipt({ ...backup, backupCompletionReference: { path: file, sha256: digest("wrong") } });
		await service.sweep(workspaces);
		expect(store.status().observations).toBe(0);
		receipt({ ...backup, backupCompletionReference: { path: file, sha256: digest(data) } });
		await service.sweep(workspaces);
		const reason =
			kind === "native"
				? "native_chat_unavailable"
				: kind === "incomplete"
					? "handback_boundary_missing"
					: "handback_not_visible";
		expect(store.status()).toMatchObject({
			observations: 1,
			chargedCalls: 0,
			recent: [{ reason, triggers: ["handback"] }],
		});
		expect(fork.opened()).toBe(0);
	});
	it("原生对话无触发时不计数，交回只记缺口，切回终端才核实同一回执", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.sessionTransport = "codex_app_server_subprocess";
		s.lastAgentConversationUserHandoffObservation = {
			observedAtMs: Date.now() - 500,
			turnSequence: 3,
			signalConfidence: "harness_turn_complete",
		};
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		await service.sweep(workspaces);
		await service.drain();
		expect(store.status().observations).toBe(0);
		receipt();
		s.lastAgentConversationUserHandoffObservation = {
			observedAtMs: Date.now(),
			turnSequence: 3,
			signalConfidence: "harness_turn_complete",
		};
		await service.sweep(workspaces);
		await service.drain();
		expect(store.status()).toMatchObject({
			observations: 1,
			recent: [{ triggers: ["handback"], reason: "native_chat_unavailable" }],
		});
		expect(fork.calls).toHaveLength(0);
		s.sessionTransport = "pty_terminal";
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.status()).toMatchObject({ observations: 1, reports: 1 });
	});
	it("默认关闭零扫描。交回与临冷重合只消耗一轮，关闭且再次启用也不重发", async () => {
		const { service, fork, host } = setup();
		await service.sweep(workspaces);
		expect(host.list).not.toHaveBeenCalled();
		store.configure(0, pilot, Date.now() - 10_000);
		receipt();
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.read({}).items[0]).toMatchObject({
			triggers: ["handback", "before_cold"],
			source: { taskId: "task", turnId: turn, handback: { candidate: completed.taskTip } },
		});
		await service.sweep(workspaces);
		service.configure(scope, 1, { ...pilot, mode: "off" });
		service.configure(scope, 2, pilot);
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
	});
	it("原件已完成但结果不可见或压缩覆盖时留下缺口，收到匹配的精简工具输出后替换为一次真实观察", async () => {
		const { service, fork } = setup();
		store.configure(0, { ...pilot, mode: "observe" }, Date.now() - 10000);
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		receipt();
		const transcript = join(path, "rollout-parent.jsonl");
		const emit = async (lines: string[]) => {
			writeFileSync(transcript, `${lines.join("\n")}\n`);
			await service.sweep(workspaces);
			await service.drain();
		};
		const missing = history().filter((line) => !line.includes("function_call"));
		await emit([...missing, line("compacted", {})]);
		expect(store.status()).toMatchObject({ observations: 1, recent: [{ reason: "handback_boundary_missing" }] });
		await emit(missing);
		expect(store.status()).toMatchObject({ observations: 1, recent: [{ reason: "handback_not_visible" }] });
		const visible = history();
		visible[4] = line("response_item", {
			type: "function_call_output",
			call_id: "tool-1",
			output: JSON.stringify({
				status: completed.status,
				landingStatus: completed.landingStatus,
				taskTip: completed.taskTip,
			}),
		});
		await emit(visible);
		expect(store.status()).toMatchObject({
			observations: 1,
			recent: [{ triggers: ["handback"], reason: "observe_only" }],
		});
		expect(fork.calls).toHaveLength(0);
	});
	it("交回无需等临冷，不同步的研究会话仅临冷触发", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10_000);
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 6000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		receipt();
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.read({}).items[0]?.triggers).toEqual(["handback"]);
	});
	it.each([
		"isShelved",
		"isStopped",
		"hasQueuedPromptDelivery",
		"hasActiveMainSessionHandover",
		"isPeerTransferBlocked",
		"hasBackgroundAgentExecutionRequiringRetention",
	] as const)("守卫生效时跳过，解除 %s 后临冷补一次", async (key) => {
		const { service, candidate, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		candidate.cardContext[key] = true;
		await service.sweep(workspaces);
		expect(fork.opened()).toBe(0);
		candidate.cardContext[key] = false;
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.read({}).items[0].triggers).toEqual(["before_cold"]);
	});
	it("批量回收期限暂不可读仍由单卡核实交回", async () => {
		const { service, host, fork } = setup();
		vi.spyOn(host, "deadlines").mockRejectedValue(new Error("unavailable"));
		store.configure(0, pilot, Date.now() - 10000);
		receipt();
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.read({}).items[0]?.triggers).toContain("handback");
	});
	it("检出回收截止时间的变化，不依赖旧的内存摘要", async () => {
		const { service, candidate, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		// 本轮没有交回，不靠重读未落盘收据触发。
		const clean = history().filter((row) => !row.includes("function_call"));
		writeFileSync(join(path, "rollout-parent.jsonl"), `${clean.join("\n")}\n`);
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.opened()).toBe(0);
		candidate.reclamationEligibleAtEpochMs = Date.now() + 100000;
		await service.sweep(workspaces);
		await service.drain();
		expect(store.read({}).items[0]?.triggers).toEqual(["before_cold"]);
	});
	it("旧回合已闭合，新交回记录迟到落盘仍能捕获", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		const previous = history()
			.filter((row) => !row.includes("function_call"))
			.map((line) => line.replaceAll(turn, "previous"));
		const transcript = join(path, "rollout-parent.jsonl");
		writeFileSync(transcript, `${previous.join("\n")}\n`);
		await service.sweep(workspaces);
		expect(fork.opened()).toBe(0);
		receipt();
		writeFileSync(transcript, `${[...previous, ...history().slice(1)].join("\n")}\n`);
		await service.sweep(workspaces);
		await service.drain();
		expect(store.read({}).items[0]).toMatchObject({ triggers: ["handback"], source: { turnId: turn } });
	});
	it("完成回执晚于投影时可补获，同模式调整预算不抹去资格", async () => {
		const { service, fork } = setup();
		const initial = store.configure(0, pilot, Date.now() - 10000);
		s.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: Date.now() - 1000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
		await service.sweep(workspaces);
		expect(fork.opened()).toBe(0);
		const policy = store.configure(1, { ...pilot, maxCalls: 24 });
		expect(policy.changedAt).toBe(initial.changedAt);
		await service.sweep(workspaces);
		receipt();
		await service.sweep(workspaces);
		await service.drain();
		expect(store.read({}).items[0]?.triggers).toEqual(["handback"]);
	});
	it.each(["advance", "replace", "stop"] as const)(
		"捕获之后父会话变化 %s，正常推进允许冻结，换主或停止不会发布",
		async (change) => {
			const { service, candidate, fork } = setup(async (_op, _text, _branch, result) => {
				s = { ...s, agentResponseGenerationTurnSequence: 4, turnOwner: "agent", userTurnKind: null };
				if (change === "replace") s.runtimeSessionIncarnationId = randomUUID();
				if (change === "stop") candidate.cardContext.isStopped = true;
				return result;
			});
			store.configure(0, pilot, Date.now() - 10000);
			await service.sweep(workspaces);
			await service.drain();
			expect(fork.calls).toHaveLength(1);
			expect(store.status()).toMatchObject({ measuredCalls: 1, reports: change === "advance" ? 1 : 0 });
		},
	);
	it("缺少当前进程的缓存锚点和真实交还不推理", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		s.startedAt = Date.now() - 1000;
		await service.sweep(workspaces);
		await service.drain();
		s.lastAgentConversationUserHandoffObservation = null;
		await service.sweep(workspaces);
		await service.drain();
		expect(fork.opened()).toBe(0);
	});
	it("重放、过期和代次失配仅记缺口，实时直投与宿主压缩共用边界", async () => {
		const { service, fork } = setup();
		store.configure(0, pilot, Date.now() - 10000);
		const body: RuntimeHookIngestRequest = {
			workspaceId: scope,
			taskId: s.taskId,
			event: "main_agent_conversation_context_compaction_started",
			agentNativeConversationSessionIdentity: s.agentNativeConversationSessionIdentity ?? undefined,
			hookEventCapturedAtEpochMs: Date.now(),
			hookRuntimeSessionIncarnationId: s.runtimeSessionIncarnationId ?? undefined,
			mainAgentConversationContextCompactionNativeTurnId: turn,
		};
		await service.beforeHook(scope, s, body, true);
		await service.beforeHook(scope, s, { ...body, hookEventCapturedAtEpochMs: Date.now() - 5000 }, false);
		await service.beforeHook(scope, s, { ...body, hookRuntimeSessionIncarnationId: randomUUID() }, false);
		expect(fork.opened()).toBe(0);
		expect(store.status().observations).toBe(3);
		await service.beforeHook(scope, s, { ...body, hookEventCapturedAtEpochMs: Date.now() }, false);
		await service.beforeCompact(scope, s);
		await service.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.read({}).items[0].triggers).toEqual(["pre_compact"]);
	});
});

describe("本机控制与读取", () => {
	it("确证人类浏览器可更新。CLI、来访与访问其他设备的请求均不可读取或更改", async () => {
		const { service } = setup();
		const client = (overrides: Partial<RuntimeTrpcContext> = {}) =>
			runtimeAppRouter.createCaller({
				reflection: service,
				workspaceScope: { workspaceId: scope, workspacePath: path },
				requestedWorkspaceId: scope,
				hasVerifiedBrowserUiSessionCookie: true,
				hasBrowserRequestOriginHeaders: true,
				webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
				hasTrustedBrowserOriginForQuotaControlPlane: true,
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
				},
				...overrides,
			} as RuntimeTrpcContext).reflection;
		expect((await client().status()).config.mode).toBe("off");
		expect((await client().configure({ revision: 0, config: pilot })).config.mode).toBe("pilot");
		expect((await client().read({})).items).toEqual([]);
		for (const opts of [
			{ authenticatedViaInternalCliTokenOnly: true },
			{ hasVerifiedBrowserUiSessionCookie: false },
			{ browserViewingPeerKanbanInstanceProjectId: "peer~ws" },
			{
				peerKanbanInstanceAccessorPrincipal: {
					grantId: "a",
					permissionLevel: "act_as_user" as const,
					accessorPersistentKanbanInstanceId: "remote",
					accessorDisplayName: "other",
				},
			},
		]) {
			await expect(client(opts).read({})).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(client(opts).status()).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(client(opts).configure({ revision: 1, config: pilot })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
	});
});
