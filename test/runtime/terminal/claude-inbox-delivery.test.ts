import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";

import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	createPendingTaskMessageInjectionRecord,
	readTaskMessageInjectionLedger,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import {
	deliverClaudeInboxMessage,
	matchClaudeInboxAcceptance,
	observeClaudeInboxFromHook,
} from "../../../src/terminal/claude-inbox-delivery";

const wire = "arbitrary \n中文\n";
const sessionId = "native-test";
const origin = { kind: "peer", verifiedPeerPid: process.pid };
const record = {
	type: "user",
	uuid: "event-1",
	sessionId,
	isMeta: true,
	turnOrigin: "peer",
	origin,
	message: {
		role: "user",
		content: `Another Claude session sent a message:\n${wire}\n\nThis came from another Claude session — peer`,
	},
};

it("只接受同一原生会话与发送者的 peer 正文，排队预览、同文真人、错误来源均不认领", () => {
	expect(matchClaudeInboxAcceptance(record, sessionId, wire, process.pid)).toEqual({
		nativeEventId: "event-1",
		queuedBehindTurn: false,
	});
	for (const change of [
		{ type: "queue-operation" },
		{ type: "system" },
		{ origin: { kind: "human" } },
		{ origin: { kind: "peer", selfSent: true } },
		{ origin: { ...origin, verifiedPeerPid: process.pid + 1 } },
		{ sessionId: "other" },
		{ isMeta: false },
		{ isSidechain: true },
		{ turnOrigin: "human" },
	])
		expect(matchClaudeInboxAcceptance({ ...record, ...change }, sessionId, wire, process.pid)).toBeNull();
	expect(matchClaudeInboxAcceptance(record, sessionId, wire.trim(), process.pid)).toBeNull();
});

it.skipIf(process.platform === "win32").each(["busy", "cancel", "lost"] as const)(
	"本地 socket %s 不写终端，同一发送意图不可重复",
	async (scenario) => {
		const directory = await mkdtemp("/tmp/kanban-inbox-");
		const sockets = join(directory, "cc-socks");
		const socketPath = join(sockets, `${process.pid}.sock`);
		const transcriptPath = join(directory, "session.jsonl");
		const ledgerPath = join(directory, "ledger.json");
		let writes = 0;
		let current = true;
		const server = createServer((socket) => {
			socket.once("data", async (data) => {
				writes++;
				const body = JSON.parse(data.toString("utf8")).message.content;
				await appendFile(
					transcriptPath,
					`${JSON.stringify({ type: "attachment", uuid: "event-2", sessionId, attachment: { type: "queued_command", commandMode: "prompt", isMeta: true, origin, prompt: body } })}\n`,
				);
			});
		});
		try {
			await mkdir(sockets, { mode: 0o700 });
			server.listen(socketPath);
			await once(server, "listening");
			vi.stubEnv("CLAUDE_CODE_TMPDIR", directory);
			vi.stubEnv("KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID", "inc-1");
			vi.stubEnv("CLAUDE_CODE_MESSAGING_SOCKET", join(directory, "other.sock"));
			expect(observeClaudeInboxFromHook()).toBeUndefined();
			vi.stubEnv("CLAUDE_CODE_MESSAGING_SOCKET", socketPath);
			const inbox = observeClaudeInboxFromHook();
			if (!inbox) throw new Error("未绑定测试收件箱");
			const idempotencyKey = "key-1";
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
				records: [
					createPendingTaskMessageInjectionRecord({
						taskId: "card",
						attemptId: "session",
						idempotencyKey,
						source: "agent",
						promptSha256: createHash("sha256").update(wire).digest("hex"),
						nowIso: new Date().toISOString(),
					}),
				],
				result: null,
			}));
			const send = () =>
				deliverClaudeInboxMessage({
					inbox,
					binding: { ledgerTaskId: "card", ledgerPath, idempotencyKey },
					taskId: "session",
					nativeSessionId: sessionId,
					text: wire,
					transcriptPath,
					isCurrent: () => current,
					validate: async () => scenario !== "cancel",
					onWrite: () => {
						if (scenario === "lost") current = false;
					},
				});
			expect(await send()).toBe(
				scenario === "cancel" ? "cancelled" : scenario === "lost" ? "unconfirmed" : "queued",
			);
			current = true;
			expect(await send()).toBe("unconfirmed");
			const [r] = await readTaskMessageInjectionLedger(ledgerPath);
			expect(r?.claude_inbox_delivery?.nativeEventId).toBe(scenario === "busy" ? "event-2" : undefined);
			expect(writes).toBe(scenario === "cancel" ? 0 : 1);
		} finally {
			vi.unstubAllEnvs();
			await new Promise<void>((done) => server.close(() => done()));
			await rm(directory, { recursive: true, force: true });
		}
	},
);
