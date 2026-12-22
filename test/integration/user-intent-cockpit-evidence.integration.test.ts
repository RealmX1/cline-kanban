import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { createHandling } from "../../src/cockpit/handling";
import { reviewItem } from "../../src/cockpit/projection";
import {
	confirmAnswer,
	handlingDirectory,
	listConfirmedCockpitRecords,
	storeEvidence,
	updateReceipt,
	withRecordLock,
} from "../../src/cockpit/records";
import { createCockpitService } from "../../src/cockpit/service";
import { registerUserIntentCommand } from "../../src/commands/user-intent";
import { runtimeBoardCardSchema } from "../../src/core/api-contract";
import type { CockpitEvidence } from "../../src/core/cockpit-contract";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../../src/state/runtime-home-path";
import { createCockpitBackfill, readCockpitProgress } from "../../src/user-intent-records/cockpit-backfill";
import {
	CockpitCollectionBusy,
	collectCockpitRecord,
	collectConfirmedCockpitRecords,
} from "../../src/user-intent-records/kanban-host-access";
import {
	createRecordsStorage,
	RecordsLockTimeout,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "../../src/user-intent-records/records-storage";
import { loadUtteranceIndex, sha256Hex } from "../../src/user-intent-records/utterance-index";
import { withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

function answer(instanceId: string | null): CockpitEvidence {
	const target = {
		requestId: randomUUID(),
		itemId: "sample",
		occurrenceId: "first",
		channel: "cockpit" as const,
	};
	return {
		actor: { kind: "browser", instanceId, sessionId: "sample-session" },
		receipt: {
			...target,
			recordId: randomUUID(),
			revision: "v1",
			handlingVersion: "second",
			recordedAt: 100,
			kind: "answer",
			result: "recorded",
			deliveryOutcome: "pending",
		},
		action: {
			...target,
			expectedRevision: "v1",
			expectedHandlingVersion: "first",
			kind: "answer",
			questionId: "sample-question",
			orderedQuestionAnswers: [{ decisionQuestionId: "format", selectedOptionIds: ["table"], freeformText: null }],
		},
		question: "选择导出格式",
		answers: [
			{
				question: "用哪种格式？",
				options: [
					{ optionId: "table", label: "表格" },
					{ optionId: "text", label: "纯文本" },
				],
				labels: ["表格"],
				text: null,
			},
		],
	};
}

async function withEvidenceStore(run: (storage: RecordsStorage) => Promise<void>) {
	const originalHome = homedir();
	await withIsolatedWorkspaceHome(async () => {
		const home = homedir();
		expect(home).not.toBe(originalHome);
		expect(handlingDirectory()).toBe(join(home, ".cline", "kanban", "cockpit"));
		vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", join(home, "intent"));
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "relations"));
		try {
			await run(createRecordsStorage(join(home, "intent")));
		} finally {
			vi.unstubAllEnvs();
		}
	});
}
it("从驾驶舱私有库按号读取，确认后只收一次，缺所属实例、未受理取消均不收", async () => {
	await withEvidenceStore(async (storage) => {
		const evidence = answer("local");
		const { recordId, requestId } = evidence.receipt;
		const collect = (id: string) => collectCockpitRecord(storage, id);
		expect(await collect(recordId)).toBe("unavailable");
		storeEvidence(evidence, "sample-workspace");
		expect(await collect(recordId)).toBe("unavailable");
		confirmAnswer(requestId);
		expect(await collect(recordId)).toBe("collected");
		updateReceipt({ ...evidence.receipt, deliveryOutcome: "delivered" });
		expect(await collect(recordId)).toBe("duplicate");
		updateReceipt({ ...evidence.receipt, result: "superseded", deliveryOutcome: "unknown" });
		expect(await collect(recordId)).toBe("duplicate");

		const missing = answer(null);
		storeEvidence(missing, "sample-workspace");
		confirmAnswer(missing.receipt.requestId);
		expect(await collect(missing.receipt.recordId)).toBe("missing_instance");
		const cancelled = answer("local");
		const { itemId, occurrenceId, channel } = cancelled.receipt;
		storeEvidence({
			...cancelled,
			question: null,
			answers: [],
			action: {
				kind: "cancelUnreceived",
				itemId,
				occurrenceId,
				channel,
				requestId: cancelled.receipt.requestId,
				expectedRevision: "v1",
				expectedHandlingVersion: "first",
			},
			receipt: {
				...cancelled.receipt,
				kind: "cancelUnreceived",
				result: "cancelled",
				deliveryOutcome: "not_applicable",
			},
		});
		expect(await collect(cancelled.receipt.recordId)).toBe("unavailable");
		const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
		expect(records).toMatchObject([
			{
				recordId,
				instanceId: "local",
				answerPrompt: "选择导出格式",
				entries: [{ question: { revision: "v1", options: ["表格", "纯文本"], selectedOptionIds: ["table"] } }],
			},
		]);
		expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.text)).toEqual(["表格"]);
	});
});

it("本人入口写入的留中只记处理，评论按原版本收录；坏证据向上抛错", async () => {
	await withEvidenceStore(async (storage) => {
		const card = runtimeBoardCardSchema.parse({
			id: "sample",
			title: "核对样例",
			prompt: "样例",
			baseRef: "main",
			startInPlanMode: true,
			createdAt: 1,
			updatedAt: 1,
		});
		const item = reviewItem("sample-workspace", card, "sample-session", null, 123);
		item.capabilities = ["comment", "hold"];
		const handling = createHandling(async () => ({ items: [item] }));
		const target = {
			itemId: item.itemId,
			occurrenceId: item.occurrenceId,
			expectedRevision: item.revision,
			expectedHandlingVersion: item.handlingVersion,
			channel: "cockpit" as const,
		};
		const held = await handling.handleItem(
			{ ...target, kind: "hold", requestId: randomUUID(), revisitAt: Date.now() + 3600000, timeZone: "UTC" },
			"browser",
		);
		expect(await collectCockpitRecord(storage, held.recordId)).toBe("ignored");
		const comment = await handling.handleItem(
			{ ...target, kind: "comment", requestId: randomUUID(), text: "复核示例" },
			"browser",
		);
		expect(await collectCockpitRecord(storage, comment.recordId)).toBe("collected");
		const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
		expect(records).toMatchObject([
			{ recordId: comment.recordId, commentTarget: { revision: item.revision }, entries: [{ text: "复核示例" }] },
		]);
		updateReceipt({ ...comment, handlingVersion: "" });
		await expect(collectCockpitRecord(storage, comment.recordId)).rejects.toThrow();
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
	});
});

function cockpitEntry(kind: "acceptAsIs" | "comment", text = "核对图例"): CockpitEvidence {
	const original = answer("local");
	const { requestId, itemId, occurrenceId, channel } = original.receipt;
	const target = {
		requestId,
		itemId,
		occurrenceId,
		channel,
		expectedRevision: "v1",
		expectedHandlingVersion: "first",
	};
	return {
		...original,
		answers: [],
		question: null,
		action:
			kind === "acceptAsIs"
				? { ...target, kind }
				: { ...target, kind, partId: "photo", point: { x: 0.25, y: 0.75 }, text },
		receipt: { ...original.receipt, kind, deliveryOutcome: "not_applicable" },
	};
}

// 这组用例未初始化持久实例身份。收录不得为这种来源自动创建身份。
function cursorPath(storage: RecordsStorage) {
	return recordsPaths.cockpitCursor(storage.rootDirectory, sha256Hex(`directory:${getRuntimeHomePath()}`));
}

it("跨页按确认号补读，读到一半退出后只从已完成的那条继续，空页不重写", async () => {
	await withEvidenceStore(async (storage) => {
		const late = answer("local");
		storeEvidence(late, "sample-workspace");
		storeEvidence(cockpitEntry("comment"));
		for (let i = 0; i < 100; i++) storeEvidence(cockpitEntry("acceptAsIs"));
		storeEvidence(answer(null));
		storeEvidence(cockpitEntry("comment", "示例剩余额度 35%"));
		confirmAnswer(late.receipt.requestId);
		const cursor = cursorPath(storage);
		const first = listConfirmedCockpitRecords({ limit: 1 }).nextCursor;
		const paused = await collectConfirmedCockpitRecords(storage, () => existsSync(cursor));
		expect(paused).toMatchObject({ collected: 1, caughtUp: false });
		expect(JSON.parse(await readFile(cursor, "utf8"))).toBe(first);
		const reopened = createRecordsStorage(storage.rootDirectory);
		const after = await collectConfirmedCockpitRecords(reopened);
		expect(after).toEqual({
			caughtUp: true,
			collected: 1,
			duplicate: 0,
			ignored: 100,
			missing_instance: 1,
			filtered: 1,
		});
		const last = listConfirmedCockpitRecords({ limit: 500 }).nextCursor;
		expect(JSON.parse(await readFile(cursor, "utf8"))).toBe(last);
		expect((await loadUtteranceIndex(reopened)).utterances.map((u) => u.text).sort()).toEqual(
			["核对图例", "表格"].sort(),
		);
		const unchanged = JSON.stringify(last);
		await writeFile(cursor, unchanged);
		expect(await collectConfirmedCockpitRecords(reopened)).toMatchObject({
			caughtUp: true,
			collected: 0,
			duplicate: 0,
		});
		expect(await readFile(cursor, "utf8")).toBe(unchanged);
	});
});

it("写完原话未存游标时可重放，并发补读不会重复或倒退", async () => {
	await withEvidenceStore(async (storage) => {
		const first = answer("local");
		storeEvidence(first);
		expect(await collectCockpitRecord(storage, first.receipt.recordId)).toBe("collected");
		expect(await collectConfirmedCockpitRecords(createRecordsStorage(storage.rootDirectory))).toMatchObject({
			duplicate: 1,
			collected: 0,
		});
		storeEvidence(cockpitEntry("comment"));
		const workers = [createCockpitBackfill(vi.fn()), createCockpitBackfill(vi.fn())];
		try {
			for (const worker of workers) worker.request();
			await Promise.all(workers.map((worker) => worker.idle()));
			expect(await readCockpitProgress(storage)).toMatchObject({ status: "caught_up" });
		} finally {
			await Promise.all(workers.map((worker) => worker.stop()));
		}
		expect((await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory))).records).toHaveLength(2);
		expect(JSON.parse(await readFile(cursorPath(storage), "utf8"))).toBe(listConfirmedCockpitRecords().nextCursor);
	});
});

it("坏游标、与来源不符的游标和缺号都停在原进度，不越过后面的有效记录", async () => {
	await withEvidenceStore(async (storage) => {
		storeEvidence(answer("local"));
		await collectConfirmedCockpitRecords(storage);
		const path = cursorPath(storage);
		const saved = await readFile(path, "utf8");
		storeEvidence(cockpitEntry("comment"));
		storeEvidence(cockpitEntry("comment", "后面的证据"));
		for (const broken of ["null", "{", JSON.stringify("bad"), JSON.stringify("v1:1:wrong")]) {
			await writeFile(path, broken);
			await expect(collectConfirmedCockpitRecords(storage)).rejects.toThrow("游标");
			expect(await readFile(path, "utf8")).toBe(broken);
		}
		await writeFile(path, saved);
		const db = new Database(join(handlingDirectory(), "handling.sqlite"), { fileMustExist: true });
		try {
			db.prepare("DELETE FROM confirmations WHERE number=2").run();
		} finally {
			db.close();
		}
		await expect(collectConfirmedCockpitRecords(storage)).rejects.toThrow("不连续");
		expect(await readFile(path, "utf8")).toBe(saved);
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
	});
});

it("同页中途读到无效证据就停止，保留此前单条游标和原话", async () => {
	await withEvidenceStore(async (storage) => {
		storeEvidence(answer("local"));
		const saved = listConfirmedCockpitRecords().nextCursor;
		const invalid = answer("local");
		invalid.answers = [];
		storeEvidence(invalid);
		storeEvidence(cockpitEntry("comment"));
		await expect(collectConfirmedCockpitRecords(storage)).rejects.toThrow("补读已停止");
		expect(JSON.parse(await readFile(cursorPath(storage), "utf8"))).toBe(saved);
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
	});
});

it("运行时处理入口唤醒补读，持久实例单独存进度，重启补齐停机期间的确认", async () => {
	await withEvidenceStore(async (storage) => {
		const warn = vi.fn();
		const worker = createCockpitBackfill(warn);
		const card = runtimeBoardCardSchema.parse({
			id: "sample",
			title: "核对样例",
			prompt: "样例",
			baseRef: "main",
			startInPlanMode: true,
			createdAt: 1,
			updatedAt: 1,
		});
		const item = reviewItem("sample-workspace", card, "sample-session", null, 123);
		item.capabilities = ["comment"];
		const service = createCockpitService(async () => ({ items: [item], sources: [] }), undefined, {}, worker.request);
		try {
			await service.handleItem(
				{
					itemId: item.itemId,
					occurrenceId: item.occurrenceId,
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
					kind: "comment",
					channel: "conversation",
					requestId: randomUUID(),
					text: "运行时提交",
				},
				"browser",
			);
			await worker.idle();
			expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.text)).toEqual(["运行时提交"]);
			const identity = await readOrCreatePersistentKanbanInstanceIdentity();
			const path = recordsPaths.cockpitCursor(
				storage.rootDirectory,
				sha256Hex(`instance:${identity.persistentKanbanInstanceId}`),
			);
			expect(JSON.parse(await readFile(path, "utf8"))).toBe(listConfirmedCockpitRecords().nextCursor);
			expect(existsSync(cursorPath(storage))).toBe(false);
		} finally {
			service.dispose();
			await worker.stop();
		}
		storeEvidence(answer(null));
		storeEvidence(answer("local"));
		worker.request();
		await worker.idle();
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
		const restarted = createCockpitBackfill(warn);
		try {
			restarted.request();
			restarted.request();
			await restarted.idle();
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("缺少所属实例"));
			expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
		} finally {
			await restarted.stop();
		}
	});
});
it("坏游标仅暂停驾驶舱，不泄露错误原文，不阻断转录命令或由命令越过缺口", async () => {
	await withEvidenceStore(async (storage) => {
		const priorCode = process.exitCode;
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const warn = vi.fn();
		const worker = createCockpitBackfill(warn);
		const invoke = async (...args: string[]) => {
			write.mockClear();
			const program = new Command();
			registerUserIntentCommand(program);
			await program.parseAsync(["user-intent", ...args, "--json"], { from: "user" });
			return JSON.parse(String(write.mock.calls.at(-1)?.[0]));
		};
		try {
			storeEvidence(cockpitEntry("comment"));
			const cursor = cursorPath(storage);
			worker.request();
			await worker.idle();
			expect(existsSync(cursor)).toBe(true);
			await writeFile(cursor, "损坏的私有标记");
			storeEvidence(answer("local"));
			worker.request();
			await worker.idle();
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("游标"));
			expect(JSON.stringify(warn.mock.calls)).not.toContain("损坏的私有标记");
			expect(await invoke("collect")).toMatchObject({ ok: true });
			expect(await invoke("coverage")).toMatchObject({ ok: true, cockpit: { status: "blocked" } });
			expect(await invoke("status")).toMatchObject({ ok: true, cockpit: { status: "blocked" } });
			expect(await invoke("search", "--keyword", "核对图例")).toMatchObject({
				ok: true,
				results: [{ text: "核对图例" }],
			});
			expect(await invoke("search", "--keyword", "表格", "--no-collect")).toMatchObject({ ok: true, results: [] });
			expect(await readFile(cursor, "utf8")).toBe("损坏的私有标记");
		} finally {
			await worker.stop();
			write.mockRestore();
			process.exitCode = priorCode;
		}
	});
});
it("同一原话目录接不同本机来源时分别保存进度，同编号按所属实例区分", async () => {
	await withEvidenceStore(async (storage) => {
		const a = cockpitEntry("comment", "第一份");
		storeEvidence(a);
		await collectConfirmedCockpitRecords(storage);
		const firstPath = cursorPath(storage);
		const saved = await readFile(firstPath, "utf8");
		await withIsolatedWorkspaceHome(async () => {
			expect(cursorPath(storage)).not.toBe(firstPath);
			const b = cockpitEntry("comment", "第二份");
			b.actor.instanceId = "other";
			b.receipt.recordId = a.receipt.recordId;
			storeEvidence(b);
			expect(await collectConfirmedCockpitRecords(storage)).toMatchObject({ caughtUp: true, collected: 1 });
			expect(existsSync(cursorPath(storage))).toBe(true);
		});
		expect(await readFile(firstPath, "utf8")).toBe(saved);
		expect(await collectConfirmedCockpitRecords(storage)).toMatchObject({
			caughtUp: true,
			duplicate: 0,
			collected: 0,
		});
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
	});
});

it("同一实例记录号对应内容冲突时保留旧引文，不能确认后面的记录", async () => {
	await withEvidenceStore(async (storage) => {
		const original = cockpitEntry("comment", "原文");
		await collectCockpitRecord(storage, original.receipt.recordId, () => original);
		if (original.action.kind !== "comment") throw new Error("示例类型不符");
		original.action.text = "改过的内容";
		storeEvidence(original);
		storeEvidence(cockpitEntry("comment", "后文"));
		await expect(collectConfirmedCockpitRecords(storage)).rejects.toThrow("内容不一致");
		expect(existsSync(cursorPath(storage))).toBe(false);
		expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.text)).toEqual(["原文"]);
	});
});

it("争锁超时与损坏分开处理，重试从原进度继续", async () => {
	await withEvidenceStore(async (storage) => {
		storeEvidence(answer("local"));
		const busy: RecordsStorage = {
			...storage,
			async withFileLock() {
				throw new RecordsLockTimeout("测试竞争");
			},
		};
		await expect(collectConfirmedCockpitRecords(busy)).rejects.toBeInstanceOf(CockpitCollectionBusy);
		expect(existsSync(cursorPath(storage))).toBe(false);
		expect(await collectConfirmedCockpitRecords(storage)).toMatchObject({ caughtUp: true, collected: 1 });
	});
});

it("处理库持续占锁时暂缓，释放后自动接续，停止可以打断退避", async () => {
	await withEvidenceStore(async (storage) => {
		const warn = vi.fn();
		const worker = createCockpitBackfill(warn);
		try {
			storeEvidence(answer("local"));
			await withRecordLock(async () => {
				await expect(collectConfirmedCockpitRecords(storage)).rejects.toBeInstanceOf(CockpitCollectionBusy);
				worker.request();
				await vi.waitFor(async () => expect(await readCockpitProgress(storage)).toMatchObject({ status: "busy" }));
				expect(existsSync(cursorPath(storage))).toBe(false);
			});
			await worker.idle();
			expect(await readCockpitProgress(storage)).toMatchObject({ status: "caught_up" });
			expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
			await withRecordLock(async () => {
				worker.request();
				await vi.waitFor(async () => expect(await readCockpitProgress(storage)).toMatchObject({ status: "busy" }));
				await worker.stop();
			});
		} finally {
			await worker.stop();
		}
	});
});

it("处理清单或单条结果查询结束后都唤醒迟到确认的补读", async () => {
	await withEvidenceStore(async (storage) => {
		const warn = vi.fn();
		const worker = createCockpitBackfill(warn);
		const service = createCockpitService(async () => ({ items: [], sources: [] }), undefined, {}, worker.request);
		try {
			const a = answer("local");
			storeEvidence(a, "sample-workspace");
			confirmAnswer(a.receipt.requestId);
			await service.listRecentHandlingRequests();
			await worker.idle();
			expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
			const b = cockpitEntry("comment");
			storeEvidence(b);
			await service.getHandlingResult({ itemId: b.receipt.itemId, requestId: b.receipt.requestId });
			await worker.idle();
			expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			service.dispose();
			await worker.stop();
		}
	});
});
