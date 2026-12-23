import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	answerCurrentDecision,
	findUndistilledUtterances,
	loadDecisionLedger,
	proposeDecision,
} from "../../../src/user-intent-records/decision-ledger";
import type {
	HostDeliveryRecord,
	HostSession,
	UserIntentHostAccess,
} from "../../../src/user-intent-records/host-access";
import { createKanbanHostAccess } from "../../../src/user-intent-records/kanban-host-access";
import {
	createRecordsStorage,
	type RecordsStorage,
	recordsPaths,
	writeJsonFileAtomic,
} from "../../../src/user-intent-records/records-storage";
import { collectUtterances, readUtteranceCoverage } from "../../../src/user-intent-records/utterance-collector";
import {
	appendUtterances,
	loadUtteranceIndex,
	retractUtterance,
	searchUtterances,
} from "../../../src/user-intent-records/utterance-index";

const id = "example";
const at = "2026-01-10T11:00:00.000Z";
const pathFor = (thread: string) =>
	join(directory, "sessions", `rollout-${id}${thread === id ? "" : `_${thread}`}.jsonl`);
function message(text: string, messageId?: string) {
	return `${JSON.stringify({
		type: "response_item",
		timestamp: at,
		payload: { type: "message", role: "user", id: messageId, content: [{ type: "input_text", text }] },
	})}\n`;
}
function header(parent?: string, prefix = "", inherited = 0) {
	return `${JSON.stringify({
		type: "session_meta",
		timestamp: at,
		payload: {
			id,
			cwd: "/fixture",
			history_mode: "paginated",
			history_base: parent
				? {
						thread_id: parent,
						end_byte_offset: Buffer.byteLength(prefix),
						end_ordinal_exclusive: inherited + prefix.split("\n").length - 1,
					}
				: undefined,
		},
	})}\n`;
}
const prefix = header() + message("沿用小写列名", "msg_a");
const root = prefix + message("回退前的建议", "msg_b");
const middle = header(id, prefix) + message("中间的建议", "msg_c");
const latest = header("second", middle, 2) + message("最后的建议", "msg_d");
let directory: string;
let storage: RecordsStorage;
let session: HostSession;
let host: UserIntentHostAccess;
let deliveries: HostDeliveryRecord[];
function program(text: string): HostDeliveryRecord {
	return { kanbanSessionId: "main", messageType: "task_action", sourceLabel: null, text, registeredAt: at };
}
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "utterance-history-"));
	await mkdir(join(directory, "sessions"));
	let tick = Date.parse(at);
	storage = createRecordsStorage(join(directory, "index"), () => new Date(++tick));
	session = {
		agent: "codex",
		workspaceId: "workspace",
		kanbanSessionId: "main",
		task: null,
		nativeSessionId: id,
		transcriptPath: pathFor(id),
	};
	deliveries = [program("程序发出的通知")];
	host = {
		...createKanbanHostAccess({
			describeNativeAcceptance: () => null,
			queryTaskCreatorCategory: async () => null,
			sendProgramMessage: async () => {
				throw new Error("不发送消息");
			},
		}),
		deviceLabel: async () => "fixture",
		listWorkspaces: async () => [{ workspaceId: "workspace", repoPath: directory }],
		listTaskCards: async () => [],
		listSessions: async () => [session],
		listDeliveries: async () => ({ deliveries, unreadableReason: null }),
	};
	await writeFile(pathFor(id), root);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});
function collect() {
	return collectUtterances({ storage, host, timeBudgetMs: null });
}
async function citedDecision() {
	await collect();
	const { utterances } = await loadUtteranceIndex(storage);
	const old = utterances.find((u) => u.messageId === "msg_b");
	if (!old) throw new Error("缺少旧引文");
	const ref = await proposeDecision(storage, utterances, {
		content: old.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: old.utteranceId, quoteText: old.text }],
		recordedBy: null,
	});
	return async () => {
		const current = (await loadUtteranceIndex(storage)).utterances;
		expect(searchUtterances(current, { keywords: ["回退前"] })).toMatchObject([
			{ utteranceId: old.utteranceId, transcript: { path: pathFor(id), startLine: 3 } },
		]);
		const ledger = await loadDecisionLedger(storage, current);
		expect(answerCurrentDecision(ledger, ref.decisionId)?.current).toMatchObject({
			status: "有效",
			quotes: [{ verified: true }],
		});
	};
}
it("一次、两次续接均按会话对账，保留截点后原话和引文，旧分片变动也重看", async () => {
	const check = await citedDecision();
	await writeFile(pathFor("second"), middle);
	session.transcriptPath = pathFor("second");
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0, notRead: [] });
	await check();
	await writeFile(pathFor("third"), latest);
	session.transcriptPath = pathFor("third");
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0, notRead: [] });
	await check();
	expect(await collect()).toMatchObject({ sessionsLookedAt: 0 });
	await writeFile(pathFor(id), root + message("旧段后来追加", "msg_e"));
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0, notRead: [] });
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(5);
});
it.each(["缺失", "损坏", "半行", "身份不符", "只剩新段", "继承边界错误"])(
	"%s 时不撤旧引文，也不撤另一份中的待重分类消息，修复后再判",
	async (failure) => {
		const check = await citedDecision();
		await writeFile(pathFor("second"), middle);
		await writeFile(pathFor("third"), latest);
		session.transcriptPath = pathFor("third");
		await collect();
		deliveries.push(program("最后的建议"));
		if (failure === "缺失" || failure === "只剩新段") await rm(pathFor("second"));
		if (failure === "只剩新段") await rm(pathFor(id));
		if (failure === "损坏") await writeFile(pathFor("second"), `${middle}{broken}\n`);
		if (failure === "半行") await writeFile(pathFor("second"), `${middle}{`);
		if (failure === "身份不符") await writeFile(pathFor("second"), middle.replace('"id":"example"', '"id":"other"'));
		if (failure === "继承边界错误")
			await writeFile(pathFor("second"), header(id, prefix, 1) + message("中间的建议", "msg_c"));
		expect(await collect()).toMatchObject({ utterancesRetracted: 0, notRead: [{ agent: "codex" }] });
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(4);
		await check();
		await writeFile(pathFor(id), root);
		await writeFile(pathFor("second"), middle);
		expect(await collect()).toMatchObject({ utterancesRetracted: 1, notRead: [] });
		expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.messageId).sort()).toEqual([
			"msg_a",
			"msg_b",
			"msg_c",
		]);
		await check();
	},
);
it("旧版缓存即使最新文件没变也重看，原号恢复误撤，不恢复确认过的程序投递", async () => {
	const check = await citedDecision();
	await writeFile(pathFor("second"), middle);
	session.transcriptPath = pathFor("second");
	await collect();
	for (const messageId of ["msg_b", "msg_a"])
		await retractUtterance(storage, `codex:${id}#${messageId}`, "模拟旧版撤销");
	deliveries.push(program("沿用小写列名"));
	const coverage = await readUtteranceCoverage(storage);
	for (const item of Object.values(coverage.sessions)) delete item.codexFiles;
	await writeJsonFileAtomic(recordsPaths.utteranceCoverage(storage.rootDirectory), coverage);
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0 });
	await check();
	expect((await loadUtteranceIndex(storage)).retractedUtteranceIds).toEqual(new Set(["codex:example#msg_a"]));
	expect(await collect()).toMatchObject({ sessionsLookedAt: 0 });
});
it("没有原生消息号时各段的同一行互不覆盖，已登记旧路径也能发现新段", async () => {
	const first = header() + message("第一份");
	await writeFile(pathFor(id), first);
	await collect();
	await writeFile(pathFor("second"), header(id, first) + message("第二份"));
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0 });
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances.map((u) => u.text)).toEqual(["第一份", "第二份"]);
	expect(utterances[0]?.messageId).toBe("line-2");
	expect(utterances[1]?.messageId).not.toBe("line-2");
});

it("归档父段的原始换行、空行和压缩事件参与截点核对", async () => {
	const original = `${prefix}\n{"type":"compacted"}\n`.replaceAll("\n", "\r\n");
	await writeFile(pathFor(id), original);
	expect(await collect()).toMatchObject({ utterancesAdded: 1, notRead: [] });
	await mkdir(join(directory, "archived_sessions"));
	await rename(pathFor(id), join(directory, "archived_sessions", `rollout-${id}.jsonl`));
	expect(await host.readTranscript(session, true)).toMatchObject({ status: "read", jsonlText: original });
	await writeFile(pathFor("second"), header(id, original) + message("续接内容", "msg_next"));
	expect(await collect()).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0, notRead: [] });
});
it("只读完整行，保留在写分片的旧引文，完成后再按整份对账", async () => {
	const check = await citedDecision();
	deliveries.push(program("沿用小写列名"));
	await writeFile(pathFor(id), `${root}${message("已写完的输入", "msg_new")}{`);
	expect(await collect()).toMatchObject({
		utterancesAdded: 1,
		utterancesRetracted: 0,
		notRead: [{ reason: "Codex 转录末行不完整" }],
	});
	await check();
	await writeFile(pathFor(id), root + message("已写完的输入", "msg_new"));
	expect(await collect()).toMatchObject({ utterancesAdded: 0, utterancesRetracted: 1, notRead: [] });
});
it("枚举和读取之间追加完整行，按读到的快照核对", async () => {
	const read = host.readTranscript;
	host.readTranscript = async (s, exact) => {
		await writeFile(pathFor(id), root + message("新增输入", "msg_new"));
		return read(s, exact);
	};
	expect(await collect()).toMatchObject({ utterancesAdded: 3, notRead: [] });
});
it("截点不成立的分片不能提供新原话，也不能撤旧话", async () => {
	await collect();
	await writeFile(pathFor("second"), header(id, prefix, 10) + message("不应采信", "msg_new"));
	expect(await collect()).toMatchObject({ utterancesAdded: 0, utterancesRetracted: 0, notRead: [{ agent: "codex" }] });
});
it("误撤期间分叉副本先入账，重读仍能恢复原号", async () => {
	const check = await citedDecision();
	const original = (await loadUtteranceIndex(storage)).utterances.find((u) => u.messageId === "msg_b");
	if (!original) throw new Error("没有引文");
	await retractUtterance(storage, original.utteranceId, "模拟误撤");
	await appendUtterances(storage, [
		{
			...original,
			utteranceId: "codex:fork#msg_b",
			nativeSessionId: "fork",
			collectedAt: storage.now().toISOString(),
		},
	]);
	await writeFile(pathFor("second"), middle);
	await collect();
	await check();
});
it("计划模式可沿已验证的父段截点核对，不能用回退掉的后续模式", async () => {
	const plan = `${header()}{"type":"turn_context","payload":{"collaboration_mode":"plan"}}\n`;
	await writeFile(pathFor(id), `${plan}{"type":"turn_context","payload":{"collaboration_mode":"default"}}\n`);
	await writeFile(
		pathFor("second"),
		`${header(id, plan)}{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"collaboration_mode":"default"}}}\n{"type":"turn_context","payload":{"collaboration_mode":"default"}}\n${message("Implement the plan.", "msg_choice")}`,
	);
	expect(await collect()).toMatchObject({ utterancesAdded: 1, notRead: [] });
	expect((await loadUtteranceIndex(storage)).utterances[0]?.selection).toBe("plan_approval");
});
it("旧版同一行号被误改指向新段时，以首次入账的分片恢复原号", async () => {
	const first = header() + message("最初的内容");
	await writeFile(pathFor(id), first);
	await collect();
	const record = (await loadUtteranceIndex(storage)).utterances[0];
	if (!record) throw new Error("缺少原始行号");
	await appendUtterances(storage, [
		{
			...record,
			text: "后续内容",
			textSha256: "wrong",
			transcript: { path: pathFor("second"), startLine: 2 },
			collectedAt: storage.now().toISOString(),
		},
	]);
	await writeFile(pathFor("second"), header(id, first) + message("后续内容"));
	await collect();
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances.find((row) => row.messageId === "line-2")?.text).toBe("最初的内容");
	expect(utterances.map((row) => row.text)).toContain("后续内容");
});
it("只缺根分片时仍收能独立核实的后两份，原因保留缺片", async () => {
	await rm(pathFor(id));
	await writeFile(pathFor("second"), middle);
	await writeFile(pathFor("third"), latest);
	session.transcriptPath = pathFor("third");
	expect(await collect()).toMatchObject({
		utterancesAdded: 2,
		utterancesRetracted: 0,
		notRead: [{ reason: "Codex 父分片缺失或读不到" }],
	});
});
it("枚举时子目录消失不会当成已读全", async () => {
	if (!host.codexTranscripts) throw new Error("缺少转录访问器");
	host.codexTranscripts.listFiles = async (root) => {
		throw Object.assign(new Error("子目录已移动"), { code: "ENOENT", path: join(root, "day") });
	};
	expect(await collect()).toMatchObject({ notRead: [{ reason: "无法列全 Codex 转录目录" }] });
});
it("已引用分叉副本时，恢复原号后待提炼不再提示同一句", async () => {
	await collect();
	const records = (await loadUtteranceIndex(storage)).utterances;
	const original = records[0];
	if (!original) throw new Error("缺少原话");
	const fork = { ...original, utteranceId: "codex:fork#msg_a", nativeSessionId: "fork" };
	await proposeDecision(storage, [fork], {
		content: fork.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: fork.utteranceId, quoteText: fork.text }],
		recordedBy: null,
	});
	expect((await findUndistilledUtterances(storage, [original, fork], 10)).total).toBe(0);
});
