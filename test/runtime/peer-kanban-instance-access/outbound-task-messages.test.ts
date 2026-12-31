import { randomUUID } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../../../src/core/terminal-input-box-contention";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import {
	applyReceipt,
	mergeQuery,
	reconcileOutboundMessage,
} from "../../../src/peer-kanban-instance-access/outbound-task-message-reconciliation";
import {
	claimOutboundChecks,
	createOutboundMessage,
	createOutboundRecorder,
	digest,
	listOutboundTaskMessages,
	markUnknown,
	updateOutbox,
} from "../../../src/peer-kanban-instance-access/outbound-task-messages";
import { createTempDir } from "../../utilities/temp-dir";

const time = Date.parse("2026-01-01T00:00:00.000Z");
const iso = new Date(time).toISOString();
const intent = {
	instanceId: "bbbbbbbbbbbb",
	workspaceId: "fixture",
	taskId: "abcde",
	idempotencyKey: "key",
	promptSha256: digest("测试"),
	byteLength: 6,
};
const row = () => createOutboundMessage(intent, "g", null, randomUUID(), time);
const key = "peer:g:key";
const answer = (status: string, fields: Record<string, unknown> = {}) => ({
	found: true,
	owningInstanceLedgerIdempotencyKey: key,
	record: {
		task_id: intent.taskId,
		idempotency_key: key,
		message_id: `terminal:abcde:${key}`,
		prompt_sha256: intent.promptSha256,
		created_at: iso,
		terminal_delivery_status_updated_at: iso,
		terminal_delivery_status: status,
		...fields,
	},
});
const success = answer("delivered_and_submit_confirmed");
const temp = createTempDir();
const dir = join(temp.path, ".cline", "kanban", "peer-kanban-instance-access");
const file = join(dir, "outbound-task-messages.json");

describe("跨实例发送观察", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", temp.path);
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(temp.path, "relations"));
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(time);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		temp.cleanup();
	});
	it("同键异文、不同发起人和会话不能借旧回执，已核实的历史不因换代回退", () => {
		const first = row();
		const retry = row();
		const changed = { ...row(), promptSha256: digest("不同") };
		const sender = { ...row(), actorHash: digest("other") };
		const side = { ...row(), attemptId: "side" };
		applyReceipt(first, success);
		applyReceipt(retry, answer("accepted_pending_submit_confirmation"));
		const rows = [sender, side, changed, retry, first];
		mergeQuery(rows, first, success, time - 1);
		expect(rows.map((item) => item.status)).toEqual(["unknown", "unknown", "unknown", "unknown", "delivered"]);
		mergeQuery(rows, first, success, time + 1);
		expect(first.status).toBe("delivered");
		const next = row();
		mergeQuery([next], next, success, time + 1);
		expect(next).toMatchObject({ status: "unknown", reason: "replaced", nextCheckAt: null });
	});
	it.each([...Object.values(TERMINAL_INPUT_BOX_FAILURE_NOTES), "fixture-secret"])(
		"只保留固定的输入框失败说明 %s",
		(detail) => {
			const item = row();
			applyReceipt(
				item,
				answer("delivery_failed", {
					terminal_delivery_failure_reason: "terminal_input_box_contended_but_unstashable",
					terminal_delivery_failure_detail: detail,
				}),
			);
			expect(item.status).toBe("failed");
			expect(item.failureDetail).toBe(detail === "fixture-secret" ? undefined : detail);
			expect(JSON.stringify(item)).not.toContain("fixture-secret");
		},
	);
	it("受理、未知、迟到接受事实同时间戳合并，仅投影固定字段", () => {
		const item = row();
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		expect(item.status).toBe("accepted");
		const fields = {
			terminal_delivery_failure_reason: "codex_native_prompt_delivery_unconfirmed",
			terminal_delivery_failure_detail: "fixture-secret",
		};
		applyReceipt(item, answer("delivery_failed", fields));
		expect(item.status).toBe("unknown");
		applyReceipt(
			item,
			answer("delivery_failed", { ...fields, claude_inbox_delivery: { nativeEventId: "fixture-private" } }),
		);
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		expect(item).toMatchObject({
			status: "native_accepted",
			remoteStatus: "delivery_failed",
			nativeAcceptance: "claude_inbox",
			nextCheckAt: null,
		});
		expect(JSON.stringify(item)).not.toContain("fixture-");
	});
	it("返回冲突时忽略附带记录，旧会话回退，拒绝未知字段值和错误的来源摘要", () => {
		const direct = { ...success, ok: false, deliveredMessageOriginLine: null };
		const conflict = row();
		applyReceipt(conflict, { ...direct, idempotencyConflict: true }, "测试");
		expect(conflict.status).toBe("failed");
		const wrong = row();
		applyReceipt(wrong, { ...direct, deliveredMessageOriginLine: "fixture" }, "测试");
		expect(wrong.status).toBe("unknown");
		const old = { ...row(), attemptId: intent.taskId };
		applyReceipt(old, success);
		expect(old.status).toBe("delivered");
		for (const [status, extra, want] of [
			["future", {}, "unknown"],
			["delivery_failed", { terminal_delivery_failure_reason: "future" }, "unknown"],
			[
				"delivery_failed",
				{ terminal_delivery_failure_reason: "no_active_terminal_session", submission_may_have_started: true },
				"unknown",
			],
			["delivery_failed", { terminal_delivery_failure_reason: "cancelled_before_delivery" }, "failed"],
			["delivery_failed", { terminal_delivery_failure_reason: "session_ended_before_delivery" }, "unknown"],
			[
				"delivery_failed",
				{ terminal_delivery_failure_reason: "session_ended_before_delivery", submission_may_have_started: false },
				"failed",
			],
			["delivered_queued_behind_active_agent_turn", {}, "queued"],
			["delivered_and_submit_confirmed", { task_id: "other" }, "unknown"],
		] as const) {
			const entry = row();
			applyReceipt(entry, answer(status, extra));
			expect(entry.status).toBe(want);
		}
	});
	it("坏账只在写时保全，敏感键和错误详情不落盘，先筛选后限量", async () => {
		const unsafe = createOutboundMessage({ ...intent, idempotencyKey: "quota-observer" }, "g", null, randomUUID());
		const confirmed = row();
		applyReceipt(confirmed, success);
		expect(
			await updateOutbox((entries) => {
				entries.push(confirmed, unsafe, row());
				return true;
			}),
		).toBe("ok");
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(await readFile(file, "utf8")).not.toContain("quota-observer");
		expect(await listOutboundTaskMessages({ unresolved: true, limit: 1 })).toMatchObject({
			total: 2,
			items: [{ nextCheckAt: null }],
		});
		await writeFile(file, "{");
		expect((await listOutboundTaskMessages()).coverage).toBe("unavailable");
		expect(await readFile(file, "utf8")).toBe("{");
		expect(
			await updateOutbox((entries) => {
				entries.push(row());
				return true;
			}),
		).toBe("recovered");
		expect((await readdir(dir)).some((name) => name.endsWith(".corrupt"))).toBe(true);
		expect(await listOutboundTaskMessages()).toMatchObject({ coverage: "gap", recoveredAt: time, total: 1 });
	});
	it("同键异文时不凭查询给任一未决行认领回执，直答冲突仍采信", () => {
		const unpaired = createOutboundMessage(intent, null, null, randomUUID());
		expect(unpaired.redacted).toBe(false);
		const first = row();
		const second = { ...row(), promptSha256: digest("different") };
		applyReceipt(
			second,
			{ ...success, ok: false, idempotencyConflict: true, deliveredMessageOriginLine: null },
			"different",
		);
		mergeQuery([second, first], first, success);
		expect(first.status).toBe("unknown");
		expect(second.status).toBe("failed");
	});
	it("较老行也不能借用新行的回执，明确查空仍允许同授权同键重试", () => {
		const prior = row();
		const latest = { ...row(), promptSha256: digest("new") };
		const entries = [latest, prior];
		mergeQuery(entries, latest, { ...success, found: false, record: null });
		expect(latest.reason).toBe("missing");
		expect(latest.nextCheckAt).not.toBeNull();
		applyReceipt(
			latest,
			{
				...success,
				ok: true,
				deliveredMessageOriginLine: null,
				record: { ...success.record, prompt_sha256: latest.promptSha256 },
			},
			"new",
		);
		mergeQuery(entries, prior, success);
		expect(prior).toMatchObject({ status: "unknown", reason: "ambiguous" });
		expect(latest.status).toBe("delivered");
	});
	it.each(["key #1=1", "quota-observer"])(
		"特殊键只用原值核对直答和手动查询，不拿脱敏值作幂等键 %s",
		(idempotencyKey) => {
			const raw = { ...intent, idempotencyKey, grantId: "g" };
			const item = createOutboundMessage(raw, "g", null, randomUUID());
			const owned = `peer:g:${idempotencyKey}`;
			const result = {
				...success,
				owningInstanceLedgerIdempotencyKey: owned,
				record: { ...success.record, idempotency_key: owned, message_id: `terminal:abcde:${owned}` },
			};
			applyReceipt(
				item,
				{
					...result,
					ok: true,
					deliveredMessageOriginLine: null,
					record: { ...result.record, terminal_delivery_status: "accepted_pending_submit_confirmation" },
				},
				"测试",
				undefined,
				raw,
			);
			expect(item.status).toBe("accepted");
			mergeQuery([item], raw, result);
			expect(item.status).toBe("delivered");
		},
	);
	it("同毫秒迟到的 pending 不能盖过失败，原生补证仍有效", () => {
		const item = row();
		const fields = { terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted" };
		applyReceipt(item, answer("delivery_failed", fields));
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		expect(item.status).toBe("unknown");
		applyReceipt(
			item,
			answer("delivery_failed", {
				...fields,
				codex_native_prompt_delivery_evidence: {
					nativeSessionId: "fixture",
					nativeTurnId: "turn",
					clientUserMessageId: "client",
					nativeUserMessageId: "user",
				},
			}),
		);
		expect(item.nativeAcceptance).toBe("codex_turn_start");
	});
	it("查询超时保留受理，pending 不读卡，读卡失败保留证据下轮核实", async () => {
		const item = row();
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		await updateOutbox((entries) => {
			entries.push(item);
			return true;
		});
		const fetcher = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
			.mockResolvedValueOnce(Response.json({ result: { data: answer("accepted_pending_submit_confirmation") } }))
			.mockResolvedValueOnce(Response.json({ result: { data: success } }))
			.mockRejectedValueOnce(new Error("unreadable"))
			.mockResolvedValueOnce(Response.json({ result: { data: success } }))
			.mockResolvedValueOnce(
				Response.json({
					result: {
						data: {
							taskCardLookupOutcome: "task_card_found_on_workspace_board",
							taskCardSnapshot: { taskCard: { createdAt: time - 1 } },
						},
					},
				}),
			);
		vi.stubGlobal("fetch", fetcher);
		const peer = {
			persistentKanbanInstanceId: item.instanceId,
			displayName: "fixture",
			ingressBaseUrl: "http://127.0.0.1:1234",
			grantId: "g",
			addedAtEpochMs: time,
			accessToken: randomUUID(),
		};
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000));
		expect((await listOutboundTaskMessages()).items[0]?.status).toBe("accepted");
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000));
		expect(fetcher).toHaveBeenCalledTimes(2);
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000));
		expect((await listOutboundTaskMessages()).items[0]).toMatchObject({
			status: "accepted",
			remoteStatus: "delivered_and_submit_confirmed",
			nextCheckAt: expect.any(Number),
		});
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000));
		expect((await listOutboundTaskMessages()).items[0]?.status).toBe("delivered");
		expect(fetcher).toHaveBeenCalledTimes(6);
		for (const [url, init] of fetcher.mock.calls) {
			expect(init?.method).toBe("GET");
			expect(String(url)).toMatch(/getPeerInstanceOriginatedTaskMessageStatus|readTaskCardWithBoardColumn/u);
		}
	});
	it("未决回执带原生接受证据就先查换代，缺本地行也不能由旧卡回执确认", async () => {
		const item = row();
		const peer = {
			persistentKanbanInstanceId: item.instanceId,
			displayName: "fixture",
			ingressBaseUrl: "http://127.0.0.1:1234",
			grantId: "g",
			addedAtEpochMs: time,
			accessToken: randomUUID(),
		};
		const accepted = answer("accepted_pending_submit_confirmation", {
			claude_inbox_delivery: { nativeEventId: "native" },
		});
		const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
			Response.json({
				result: {
					data: {
						taskCardLookupOutcome: "task_card_found_on_workspace_board",
						taskCardSnapshot: { taskCard: { createdAt: time + 1 } },
					},
				},
			}),
		);
		vi.stubGlobal("fetch", fetcher);
		expect(await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000), accepted, undefined, item.id)).toBe(
			"mismatch",
		);
		await updateOutbox((entries) => {
			entries.push(item);
			return true;
		});
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000), accepted);
		expect((await listOutboundTaskMessages()).items[0]).toMatchObject({ status: "unknown", reason: "replaced" });
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it("读卡暂时失败后即使再次查空也保留受理和待核回执", () => {
		const item = row();
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		applyReceipt(item, success, undefined, null);
		applyReceipt(item, { ...success, found: false, record: null });
		expect(item).toMatchObject({ status: "accepted", remoteStatus: "delivered_and_submit_confirmed" });
		const prior = row();
		markUnknown(prior, "missing");
		applyReceipt(prior, success, undefined, null);
		expect(prior.reason).toBe("unconfirmed");
	});
	it("单行损坏保全其余记录，覆盖告警在历史窗口后过期", async () => {
		await updateOutbox((entries) => {
			entries.push(row());
			return true;
		});
		const document = JSON.parse(await readFile(file, "utf8"));
		document.entries.push({ ...row(), status: "other" });
		await writeFile(file, JSON.stringify(document));
		expect((await listOutboundTaskMessages()).recoveredAt).toBeUndefined();
		expect(await listOutboundTaskMessages()).toMatchObject({ total: 1, coverage: "gap" });
		await updateOutbox((entries) => {
			entries.push(row());
			return true;
		});
		expect(await listOutboundTaskMessages()).toMatchObject({ total: 2, coverage: "gap" });
		vi.setSystemTime(time + 31 * 86400_000);
		expect((await listOutboundTaskMessages()).coverage).toBe("ok");
		await expect(listOutboundTaskMessages({ limit: -1 })).rejects.toThrow();
	});
	it("并发增量不丢，丢失配对或变更授权就停止查询", async () => {
		await Promise.all(
			[0, 1].map(() =>
				updateOutbox((entries) => {
					entries.unshift(row());
					return true;
				}),
			),
		);
		await reconcileOutboundMessage(row(), null, new AbortController().signal);
		const list = await listOutboundTaskMessages();
		expect(list.total).toBe(2);
		expect(list.items.every((item) => item.reason === "unpaired" && item.nextCheckAt === null)).toBe(true);
	});
	it("同一授权的配置变化丢弃本轮，只有授权变更才判撤权", async () => {
		const item = row();
		applyReceipt(item, answer("accepted_pending_submit_confirmation"));
		await updateOutbox((entries) => {
			entries.push(item);
			return true;
		});
		const peer = {
			persistentKanbanInstanceId: item.instanceId,
			displayName: "fixture",
			ingressBaseUrl: "http://127.0.0.1:1234",
			grantId: "new",
			addedAtEpochMs: time,
			accessToken: randomUUID(),
		};
		expect(await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000), undefined, -1)).toBe("stale");
		expect((await listOutboundTaskMessages()).items[0]?.status).toBe("accepted");
		await reconcileOutboundMessage(item, peer, AbortSignal.timeout(1000));
		expect((await listOutboundTaskMessages()).items[0]).toMatchObject({
			status: "unknown",
			reason: "revoked",
			nextCheckAt: null,
		});
	});
	it("发前持久化卡住 450ms 后放行，迟到写入仍先于回执写入", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const save = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = () => {};
		const reached = new Promise<void>((resolve) => {
			started = resolve;
		});
		const spy = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockImplementationOnce(async (...args) => {
			started();
			await gate;
			await save(...args);
		});
		try {
			const record = createOutboundRecorder();
			const entry = createOutboundMessage(intent, "g", null, randomUUID());
			const before = record((entries) => {
				entries.push(entry);
				return true;
			});
			await reached;
			await vi.advanceTimersByTimeAsync(450);
			expect(await before).toBe("timeout");
			const after = record((entries) => {
				const stored = entries.find((item) => item.id === entry.id);
				if (stored) applyReceipt(stored, success);
				return true;
			});
			release();
			expect(await after).toBe("ok");
			expect((await listOutboundTaskMessages()).items[0]?.status).toBe("delivered");
		} finally {
			release();
			spy.mockRestore();
		}
	});
	it("达到容量淘汰旧行且暴露覆盖缺口", async () => {
		const initial = row();
		await updateOutbox((entries) => {
			for (let i = 0; i <= 2000; i++) entries.push({ ...initial, id: randomUUID(), idempotencyKey: String(i) });
			return true;
		});
		expect(await listOutboundTaskMessages({ limit: 1 })).toMatchObject({
			coverage: "gap",
			total: 2000,
			items: [{ idempotencyKey: "0" }],
		});
	});
	it("每轮先扣持久预算、不重复认领，跨日保留门控到期后的两轮，过期不再查", async () => {
		const item = row();
		markUnknown(item, "unconfirmed");
		await updateOutbox((entries) => {
			entries.push(item);
			return true;
		});
		const offsets = [45, 120, 360, 900, 3600, 10800, 28800, 57600, 86700, 88200];
		for (const [i, offset] of offsets.entries()) {
			const now = time + offset * 1000;
			expect(await claimOutboundChecks(now)).toMatchObject([{ id: item.id, checks: i + 1 }]);
			expect(await claimOutboundChecks(now)).toHaveLength(0);
		}
		expect(await claimOutboundChecks(time + 25 * 3600_000)).toHaveLength(0);
		expect(await listOutboundTaskMessages()).toMatchObject({
			items: [{ status: "unknown", reason: "expired", checks: 10, nextCheckAt: null }],
		});
		vi.setSystemTime(time + 30 * 24 * 3600_000);
		expect((await listOutboundTaskMessages()).total).toBe(0);
	});
});
