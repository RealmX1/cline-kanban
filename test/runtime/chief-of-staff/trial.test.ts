import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalControl } from "../../../src/chair/local";
import { installChair } from "../../../src/chair/owner";
import { Trial } from "../../../src/chair/trial";
import { findTrial, type TrialOperation } from "../../../src/chair/trial-config";
import { createTrialEvidence } from "../../../src/chair/trial-evidence";
import { AlreadyLaunchedWithoutBinding } from "../../../src/chair/trial-owner";
import { type HostOptions, launchHost, type TrialHost } from "../../../src/chief-of-staff/host";
import { getKanbanRuntimePort } from "../../../src/core/runtime-endpoint";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../../../src/state/runtime-home-path";
import {
	BROWSER_UTTERANCE_SCHEMA_VERSION,
	BrowserRecordError,
	collectBrowserRecord,
} from "../../../src/user-intent-records/browser-records";
import {
	formatDecisionReference,
	proposeDecision,
	UserIntentRecordsError,
} from "../../../src/user-intent-records/decision-ledger";
import { createRecordsStorage } from "../../../src/user-intent-records/records-storage";
import { loadUtteranceIndex } from "../../../src/user-intent-records/utterance-index";

let root: string;
let dir: string;
let instanceId: string;
let service: Trial | undefined;
const text = "样例只保留两列";
const session = "owner";
const target = { taskId: "child", workspaceId: "studio", taskCreatedAt: 123 };
const task = { workspaceId: "studio", taskId: "child", taskCreatedAtEpochMs: 123 };
const fingerprint = "c".repeat(64);
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "trial-"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "ledger"));
	vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", join(root, "intent"));
	dir = join(getRuntimeHomePath(), "chief-of-staff");
	instanceId = (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
});
afterEach(async () => {
	await service?.close();
	service = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});
function select(port = getKanbanRuntimePort()) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "trial.json");
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			instanceId,
			port,
			task: target,
			creator: { workspaceId: "studio", taskId: "parent", taskCreatedAt: 12 },
		}),
		{ mode: 0o600 },
	);
	return path;
}
async function setup(assigned = false) {
	const store = await findTrial();
	if (!store) throw new Error("缺少隔离试用目录");
	let disconnect = () => {};
	const evidence = createTrialEvidence;
	const launch = vi.fn(async (options: HostOptions): Promise<TrialHost> => {
		disconnect = options.onDisconnect;
		const app = await launchHost({ ...options, readOnly: true });
		return { ...app, basis: async () => ({ inputId: "message", text, discussionId: "main", reference: null }) };
	});
	const trial = new Trial(
		store,
		{
			workspacePath: () => root,
			context: () => ({
				taskCardActionApi: {
					startTaskCardAgentSessionMovingItIntoInProgress: vi.fn(),
					updateTaskCardFieldValues: vi.fn(),
				},
				runtimeApi: { enqueueAgentIdleGatedProgrammaticTaskChatMessage: vi.fn() },
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
				},
			}),
			serialize: async (fn) => fn(),
			live: () => null,
		},
		{ launchHost: launch, createTrialEvidence: evidence, hostingReady: async () => true },
	);
	const installed = vi.spyOn(trial.installation, "ready");
	const board = await installChair(trial.installation, async () => {
		throw Error("不得真实派送");
	});
	if (!board.trial) throw Error("未安装试用");
	if (assigned) vi.spyOn(board.trial, "attached").mockReturnValue(true);
	const preview = vi
		.spyOn(board.trial, "preview")
		.mockResolvedValue({ title: "核对列名", prompt: text, started: false, fingerprint });
	await trial.installed(board);
	service = trial;
	return {
		store,
		trial,
		launch,
		preview,
		admin: installed.mock.calls[0][0],
		owner: board.trial,
		board,
		disconnect: () => disconnect(),
	};
}
it("未选择本机卡时不建库，不接受错误端口、公开文件或跨实例项目", async () => {
	expect(await findTrial()).toBeUndefined();
	expect(existsSync(dir)).toBe(false);
	const path = select(20);
	expect(await findTrial()).toBeUndefined();
	select();
	chmodSync(path, 0o644);
	expect(await findTrial()).toBeUndefined();
	chmodSync(path, 0o600);
	writeFileSync(path, readFileSync(path, "utf8").replace("studio", "away~studio"));
	expect(await findTrial()).toBeUndefined();
});
it("远端只能凭当前版本从关闭状态启动一次，不触发选卡或签发预览", async () => {
	select();
	const { trial, launch, preview } = await setup();
	const revision = trial.conversationStartRevision();
	expect(revision).toBeTruthy();
	await expect(trial.startConversation("expired")).rejects.toThrow();
	const first = trial.startConversation(revision ?? "");
	await expect(trial.startConversation(revision ?? "")).rejects.toThrow();
	await first;
	expect(trial.conversationStartRevision()).toBeNull();
	expect(launch).toHaveBeenCalledTimes(1);
	expect(preview).not.toHaveBeenCalled();
	expect(trial.connection).toBeDefined();
});
it("远端启动失败不泄漏模型目录，可重新核验资格", async () => {
	select();
	const { trial, launch } = await setup();
	launch.mockRejectedValueOnce(new Error("private"));
	await expect(trial.startConversation(trial.conversationStartRevision() ?? "")).rejects.toMatchObject({
		message: "启动失败，请在主持设备核对试用状态。",
	});
	expect(trial.conversationStartRevision()).toBeTruthy();
});
it("仅查看启动不签发、不收录，停止后单例锁已释放", async () => {
	select();
	const { trial, store, launch } = await setup();
	const start = await trial.status(session);
	expect(start?.mode).toBe("off");
	expect(launch).not.toHaveBeenCalled();
	const viewed = await trial.act(session, { action: "readOnly", revision: start?.revision ?? "" });
	expect(viewed?.mode).toBe("readOnly");
	expect(viewed?.ticket).toBeUndefined();
	expect(await trial.connection?.snapshot()).toMatchObject({ writable: false });
	expect(existsSync(join(root, "intent", "browser-submissions.jsonl"))).toBe(false);
	expect(existsSync(join(store.root, "control.json"))).toBe(false);
	const stopped = await trial.act(session, { action: "stop", revision: viewed?.revision ?? "" });
	expect(stopped?.mode).toBe("off");
	const again = await trial.act(session, { action: "start", revision: stopped?.revision ?? "" });
	expect(again?.mode).toBe("chat");
});
it("只有已启动、无受管记录、无待送委托时，状态和对话才一致标为只问答", async () => {
	select();
	const { trial, board, launch, owner, preview } = await setup();
	const reason = new AlreadyLaunchedWithoutBinding();
	preview.mockRejectedValue(reason);
	const view = await trial.act(session, { action: "start", revision: (await trial.status(session))?.revision ?? "" });
	expect(view).toMatchObject({ mode: "chat", questionsOnly: true });
	expect(view?.reason).toBeUndefined();
	expect(view?.ticket).toBeUndefined();
	expect(await trial.status(session, task)).toBeNull();
	const check = launch.mock.calls[0][0].questionsOnly;
	expect(await check?.(reason)).toBe(true);
	const managed = vi.spyOn(board, "isManaged").mockResolvedValue(true);
	expect(await check?.(reason)).toBe(false);
	managed.mockResolvedValue(false);
	const deliveries = vi.spyOn(owner, "readDeliveries");
	for (const status of ["queued", "unknown"] as const) {
		deliveries.mockResolvedValue([{ deliveryId: "prior", status }]);
		expect(await check?.(reason)).toBe(false);
		expect((await trial.status(session))?.reason).toBe(reason.message);
	}
	deliveries.mockRejectedValueOnce(new Error("暂未读全"));
	expect(await check?.(reason)).toBe(false);
	deliveries.mockResolvedValue([]);
	vi.spyOn(owner, "attached").mockReturnValueOnce(true);
	expect(await check?.(reason)).toBe(false);
	const ambiguous = new TRPCError({ code: "PRECONDITION_FAILED", message: reason.message });
	preview.mockRejectedValue(ambiguous);
	expect(await check?.(ambiguous)).toBe(false);
	const unverified = await trial.status(session);
	expect(unverified?.questionsOnly).toBeUndefined();
	expect(unverified?.reason).toBe(reason.message);
	select(20);
	expect(await check?.(reason)).toBe(false);
});

it("预览绑定本人会话及原卡版本，换人或改题后不得签发", async () => {
	select();
	const { trial, preview, store } = await setup();
	const first = await trial.act(session, { action: "start", revision: (await trial.status(session))?.revision ?? "" });
	expect(first?.ticket).toBeTruthy();
	const action = { action: "sign" as const, revision: first?.revision ?? "", ticket: first?.ticket };
	await expect(trial.act("other", action)).rejects.toThrow("变化");
	preview.mockResolvedValue({ title: "改题", prompt: text, fingerprint: "a".repeat(64), started: false });
	await expect(trial.act(session, action)).rejects.toThrow("变化");
	const updated = await trial.status(session);
	expect(updated?.title).toBe("改题");
	expect(updated?.ticket).not.toBe(first?.ticket);
	expect(existsSync(join(store.root, "control.json"))).toBe(false);
});
async function seedRunning() {
	select();
	const store = await findTrial();
	if (!store) throw Error("试用目录未创建");
	const storage = createRecordsStorage(join(root, "intent"));
	await collectBrowserRecord(
		storage,
		{
			v: BROWSER_UTTERANCE_SCHEMA_VERSION,
			recordId: randomUUID(),
			channel: "conversation",
			instanceId,
			kind: "message",
			recordedAt: 10,
			browserSessionId: session,
			entries: [{ text, composed: false }],
		},
		{ actor: "verified_browser", sessionId: session, rejectText: () => false },
	);
	const { utterances } = await loadUtteranceIndex(storage);
	const reference = formatDecisionReference(
		await proposeDecision(storage, utterances, {
			content: text,
			strength: "stated_on_its_own",
			recordedBy: null,
			quotes: [{ source: "utterance_index", utteranceId: utterances[0].utteranceId, quoteText: text }],
		}),
	);
	const prior: TrialOperation = {
		selection: store.selected,
		delegationId: randomUUID(),
		registeredAt: Date.now(),
		fingerprint,
		title: "核对列名",
		discussionId: "main",
		inputId: randomUUID(),
		basisText: text,
		reference,
		registerId: randomUUID(),
		startId: randomUUID(),
		phase: "running",
		approval: { actorHash: fingerprint, previewHash: fingerprint, at: Date.now() },
	};
	store.save(prior);
	return prior;
}
it("重启后有预留未绑定的委托，启动聊天仍保留原拒绝", async () => {
	const prior = await seedRunning();
	const store = await findTrial();
	if (!store) throw Error("缺少试用记录");
	store.save({ ...prior, phase: "reserved" });
	const { trial, preview } = await setup();
	const error = new AlreadyLaunchedWithoutBinding();
	preview.mockRejectedValue(error);
	const initial = await trial.status(session);
	expect(initial?.mode).toBe("off");
	const view = await trial.act(session, { action: "start", revision: initial?.revision ?? "" });
	expect(view?.mode).toBe("chat");
	expect(view?.questionsOnly).toBeUndefined();
	expect(view?.reason).toBe(error.message);
});

it("重启交接时旧看板不再提供重签预览，包含已经开始的读取", async () => {
	await seedRunning();
	const { trial, preview } = await setup();
	preview.mockImplementationOnce(async () => {
		await trial.close();
		return { title: "核对列名", prompt: text, fingerprint, started: true };
	});
	await expect(trial.status(session)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	await expect(trial.status(session)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	expect(preview).toHaveBeenCalledOnce();
});
it("看板重启后原卡保持受管，助理离线且存在未确认投递时仍能拿回，保留未知清单", async () => {
	const work = await seedRunning();
	const { trial, owner, launch, store, preview } = await setup();
	preview.mockResolvedValue({ title: "核对列名", prompt: text, fingerprint, started: true });
	const finish = vi.spyOn(owner, "release");
	vi.spyOn(owner, "readDeliveries").mockResolvedValue([
		{ deliveryId: "q", status: "unknown", summary: "核对日期" },
		{ deliveryId: "c", status: "cancelled", summary: "确认颜色" },
	]);
	const paused = await trial.status(session, task);
	expect(paused?.mode).toBe("paused");
	expect(await trial.status(session, { ...task, taskCreatedAtEpochMs: 42 })).toBeNull();
	expect(launch).not.toHaveBeenCalled();
	const ended = await trial.act(session, { action: "end", revision: paused?.revision ?? "" });
	expect(finish).toHaveBeenCalledOnce();
	expect(ended?.mode).toBe("ended");
	expect(ended?.deliveries).toEqual(["结果未知，已冻结 · 核对日期", "未送出，已取消 · 确认颜色"]);
	expect((await trial.status(session, task))?.deliveries).toEqual(ended?.deliveries);
	expect(store.matches()).toBe(true);
	expect((await findTrial())?.prior).toMatchObject({ delegationId: work.delegationId, phase: "ended" });
	expect(launch).not.toHaveBeenCalled();
});
it("改动或移走选卡配置只允许结束，不把旧任换到新卡", async () => {
	await seedRunning();
	const file = join(dir, "trial.json");
	writeFileSync(file, readFileSync(file, "utf8").replace("child", "other"));
	const { trial, store } = await setup();
	expect(store.matches()).toBe(false);
	const view = await trial.status(session, task);
	expect(view?.ticket).toBeUndefined();
	expect((await trial.act(session, { action: "end", revision: view?.revision ?? "" }))?.mode).toBe("ended");
});
it("冻结只取消主持权，点一次恢复沿用原委托，结束操作优先于迟到的重签", async () => {
	const prior = await seedRunning();
	const { trial, preview, owner, store, disconnect } = await setup();
	preview.mockResolvedValue({ title: prior.title, prompt: text, fingerprint, started: true });
	const bind = vi.spyOn(LocalControl.prototype, "bind").mockResolvedValue(undefined);
	const subscribe = vi.spyOn(LocalControl.prototype, "subscribe").mockResolvedValue(undefined);
	const attach = vi.spyOn(owner, "attach").mockResolvedValue({ started: true });
	const signed = async () => {
		const view = await trial.status(session);
		if (!view?.ticket) throw Error(view?.reason ?? "缺少恢复入口");
		const action = { action: "sign" as const, revision: view.revision, ticket: view.ticket };
		const active = await trial.act(session, action);
		expect(active?.mode).toBe("active");
		expect(active?.ticket).toBeUndefined();
		await expect(trial.act(session, action)).rejects.toThrow("改变");
		return active;
	};
	const first = await signed();
	expect(JSON.stringify(first)).not.toContain(attach.mock.calls[0][0].secret);
	expect(readFileSync(join(store.root, "control.json"), "utf8")).not.toContain(attach.mock.calls[0][0].secret);
	expect(bind).toHaveBeenCalledWith(prior.delegationId, target, prior.reference);
	expect(subscribe).toHaveBeenCalledWith(prior.delegationId, true);
	disconnect();
	await vi.waitFor(async () => expect((await trial.status(session))?.ticket).toBeTruthy());
	expect(trial.connection).toBeUndefined();
	expect(trial.installation.trial?.isCurrent(attach.mock.calls[0][0].grant)).toBe(false);
	const second = await signed();
	expect(attach).toHaveBeenCalledTimes(2);
	expect(attach.mock.calls[1][0].grant).not.toBe(attach.mock.calls[0][0].grant);
	expect(attach.mock.calls[1][1].delegationId).toBe(attach.mock.calls[0][1].delegationId);
	expect((await trial.act(session, { action: "end", revision: second?.revision ?? "" }))?.mode).toBe("ended");
	expect(trial.installation.trial?.isCurrent(attach.mock.calls[1][0].grant)).toBe(false);
});
it("亲选和维持时前置拒绝返回过期，可能已经落盘的故障即使断管也只提示核对结果", async () => {
	const prior = await seedRunning();
	const { trial, preview, owner, launch, disconnect } = await setup();
	preview.mockResolvedValue({ title: prior.title, prompt: text, fingerprint, started: true });
	vi.spyOn(LocalControl.prototype, "bind").mockResolvedValue();
	vi.spyOn(LocalControl.prototype, "subscribe").mockResolvedValue();
	vi.spyOn(owner, "attach").mockResolvedValue({ started: true });
	const view = await trial.status(session);
	if (!view?.ticket) throw Error("缺少恢复入口");
	const active = await trial.act(session, { action: "sign", revision: view.revision, ticket: view.ticket });
	const launched = launch.mock.results.at(-1);
	if (active?.mode !== "active" || launched?.type !== "return") throw Error("试用未启动");
	const confirm = vi.spyOn(await launched.value, "confirmChange");
	const request = {
		action: "confirmChange" as const,
		inputId: randomUUID(),
		revision: active.revision,
		selectionId: randomUUID(),
	};
	const stale = { code: "PRECONDITION_FAILED", message: "请核对原消息和当前要求" };
	await expect(trial.act("", request)).rejects.toMatchObject(stale);
	expect(confirm).not.toHaveBeenCalled();
	for (const error of [
		new Error("本人输入证据缺失"),
		new Error("未核实本人选择"),
		new Error("决定并非本次委托独有，暂停核对"),
		new Error("预期决定已改变，请重读后判断"),
		new BrowserRecordError("filtered", "内容不适合收录"),
		new BrowserRecordError("conflict", "记录号对应的内容已变化"),
		new UserIntentRecordsError("quote_not_verified", "内部原话详情"),
	]) {
		confirm.mockRejectedValueOnce(error);
		await expect(trial.act(session, request)).rejects.toMatchObject(stale);
	}
	const dependency = new TRPCError({ code: "PRECONDITION_FAILED", message: "工作依据没有读全，请先核对。" });
	confirm.mockRejectedValueOnce(dependency);
	await expect(trial.act(session, { ...request, action: "keepChange" })).rejects.toBe(dependency);
	expect(confirm).toHaveBeenLastCalledWith(request.inputId, request.revision, request.selectionId, session, false);
	confirm.mockRejectedValueOnce(new Error("上一轮仍在进行，请稍后再试"));
	await expect(trial.act(session, request)).rejects.toMatchObject({ code: "CONFLICT" });
	const unknown = { code: "SERVICE_UNAVAILABLE", message: "核对结果待确认，请先查看原消息。" };
	confirm.mockRejectedValueOnce(new BrowserRecordError("invalid", "本人记录不可读"));
	await expect(trial.act(session, request)).rejects.toMatchObject(unknown);
	confirm.mockImplementationOnce(async () => {
		disconnect();
		throw new Error("回执存储的内部诊断");
	});
	await expect(trial.act(session, request)).rejects.toMatchObject(unknown);
});
it("签发卡片核验仍在等待时结束试用，迟到的核验不能重新领卡", async () => {
	await seedRunning();
	const { trial, owner, preview } = await setup();
	const card = { title: "核对列名", prompt: text, fingerprint, started: true };
	preview.mockResolvedValue(card);
	await vi.waitFor(async () => expect((await trial.status(session))?.ticket).toBeTruthy());
	const view = await trial.status(session);
	if (!view?.ticket) throw Error("缺少恢复入口");
	let resume = () => {};
	const stalled = new Promise<typeof card>((done) => {
		resume = () => done(card);
	});
	preview.mockReturnValueOnce(stalled);
	const attach = vi.spyOn(owner, "attach");
	const sign = trial.act(session, { action: "sign", revision: view.revision, ticket: view.ticket });
	await trial.act(session, { action: "end", revision: view.revision });
	resume();
	await expect(sign).rejects.toThrow();
	expect(attach).not.toHaveBeenCalled();
	expect((await trial.status(session))?.mode).toBe("ended");
});
it("私有记录损坏或变为宽权限时只开放归还，不阻断启动，不从旧记录恢复写权", async () => {
	await seedRunning();
	const original = await findTrial();
	if (!original) throw Error("缺少原试用");
	const file = join(original.root, "control.json");
	chmodSync(file, 0o644);
	expect((await findTrial())?.damaged).toBe(true);
	chmodSync(file, 0o600);
	writeFileSync(file, "bad");
	const { trial, store, launch } = await setup();
	const paused = await trial.status(session);
	expect(paused?.mode).toBe("paused");
	expect(paused?.ticket).toBeUndefined();
	expect(store.matches()).toBe(false);
	await expect(trial.act(session, { revision: paused?.revision ?? "", action: "start" })).rejects.toThrow();
	await trial.act(session, { revision: paused?.revision ?? "", action: "end" });
	expect(await trial.status(session, task)).toBeNull();
	expect(launch).not.toHaveBeenCalled();
});
it("首签在绑定前失败不会把原卡锁给助理", async () => {
	select();
	const { trial, owner } = await setup();
	const started = await trial.act(session, {
		action: "start",
		revision: (await trial.status(session))?.revision ?? "",
	});
	await expect(
		trial.act(session, { action: "sign", ticket: started?.ticket, revision: started?.revision ?? "" }),
	).rejects.toThrow();
	expect(owner.attached()).toBe(false);
	expect(await trial.status(session, task)).toBeNull();
	expect((await trial.status(session))?.mode).toBe("chat");
});
it("吊销持续忙时仍先取消在队消息，展示重试停写，没有重签票也能结束", async () => {
	await seedRunning();
	const { trial, owner, admin } = await setup();
	const suspend = vi.spyOn(owner, "suspend");
	const busy = vi.spyOn(admin, "current").mockImplementation(() => {
		throw Error("busy");
	});
	vi.useFakeTimers();
	try {
		const view = await trial.status(session, task);
		const result = trial.act(session, { action: "freeze", revision: view?.revision ?? "" });
		await vi.advanceTimersByTimeAsync(6500);
		await result;
		const paused = await trial.status(session);
		expect(suspend).toHaveBeenCalled();
		expect(paused?.ticket).toBeUndefined();
		expect(paused?.retryFreeze).toBe(true);
		busy.mockRestore();
		await trial.act(session, { action: "end", revision: paused?.revision ?? "" });
		expect(await trial.status(session, task)).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});
it("重签已拉起宿主且仍在绑定，另一端在最初画面点击急停仍有效", async () => {
	await seedRunning();
	const { trial, owner, preview } = await setup();
	preview.mockResolvedValue({ title: "核对列名", prompt: text, fingerprint, started: true });
	const view = await trial.status(session);
	if (!view?.ticket) throw Error("缺少恢复入口");
	let release = () => {};
	const pause = new Promise<{ started: boolean }>((done) => {
		release = () => done({ started: true });
	});
	const attach = vi.spyOn(owner, "attach").mockReturnValueOnce(pause);
	const attempt = trial.act(session, { action: "sign", revision: view.revision, ticket: view.ticket });
	await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
	await trial.act(session, { action: "freeze", revision: view.stopRevision });
	expect(trial.installation.trial?.isCurrent(attach.mock.calls[0][0].grant)).toBe(false);
	release();
	await expect(attempt).rejects.toThrow("暂停");
	expect((await trial.status(session))?.mode).toBe("paused");
});
it("首启确未拉起时，重签保留委托而换启动号，核验与新首启使用同一号", async () => {
	const original = await seedRunning();
	const saved = await findTrial();
	if (!saved || !original.reference) throw Error("缺少原始记录");
	saved.save({ ...original, phase: "reserved" });
	const { trial, board, owner, preview } = await setup(true);
	preview.mockResolvedValue({ title: original.title, prompt: text, fingerprint, started: false, retryStart: true });
	const attach = vi.spyOn(owner, "attach").mockResolvedValue({ started: false });
	vi.spyOn(LocalControl.prototype, "bind").mockResolvedValue();
	vi.spyOn(LocalControl.prototype, "subscribe").mockResolvedValue();
	const attempts: string[] = [];
	vi.spyOn(board, "authorized").mockImplementation(() => ({
		retryRevision: vi.fn(),
		cockpit: vi.fn(),
		write: async (_ctx, _scope, request) => {
			if (request.kind !== "register" && request.kind !== "start") throw Error("意外操作");
			if (request.kind === "start") attempts.push(request.operationId);
			return {
				taskId: target.taskId,
				createdAt: target.taskCreatedAt,
				result: request.kind === "register" ? "registered" : "started",
				references: request.references,
			};
		},
	}));
	const view = await trial.status(session);
	if (!view?.ticket) throw Error("缺少同意入口");
	const active = await trial.act(session, { action: "sign", revision: view.revision, ticket: view.ticket });
	expect(active?.mode).toBe("active");
	const updated = (await findTrial())?.prior;
	expect(attach.mock.calls[0][1].delegationId).toBe(original.delegationId);
	expect(updated?.startId).not.toBe(original.startId);
	expect(attempts).toEqual([updated?.startId]);
	expect(updated?.phase).toBe("running");
});
