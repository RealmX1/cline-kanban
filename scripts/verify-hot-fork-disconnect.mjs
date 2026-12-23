// 仅由受管回环入口调用。控制端连接在子模型尚未返回时断开，观察连接独立持有。
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { withRunningCodexAppServerControlSocketConnection as connect } from "../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection.ts";
import { captureCodexFork, CodexForkTurns } from "../src/hot-fork/codex.ts";
import { recoverDisconnectedChild } from "../src/hot-fork/task-host.ts";

export async function verifyDisconnect({ endpoint, parent, observer, loopback }) {
	assert(loopback);
	const arrived = Promise.withResolvers(),
		release = Promise.withResolvers();
	loopback.hold = async () => {
		arrived.resolve();
		await release.promise;
	};
	const turns = new CodexForkTurns();
	const terminals = async (threadId) =>
		(await observer.request("thread/backgroundTerminals/list", { threadId, limit: 2 })).data.length;
	const state = async (threadId) =>
		(await observer.request("thread/read", { threadId, includeTurns: false })).thread.status.type;
	const source = parent.session.thread.id;
	let threadId, turnId;
	try {
		await connect(
			async (port) => {
				const child = await captureCodexFork(port, parent.session, parent.turnId);
				threadId = child.thread.id;
				assert.notEqual(threadId, source);
				await turns.send(port, child, "TEST_ISOLATED_CHILD_TERMINAL", AbortSignal.timeout(15000));
				assert.equal(await terminals(source), 0);
				assert.equal(await terminals(threadId), 1);
				const { turn } = await port.request("turn/start", {
					threadId,
					input: [{ type: "text", text: "TEST_HOLD_CHILD", text_elements: [] }],
				});
				turnId = turn.id;
				await Promise.race([
					arrived.promise,
					delay(15000, null, { ref: false }).then(() => {
						throw Error("未进入子模型请求");
					}),
				]);
				assert.equal(await state(threadId), "active");
				// 退出回调后底层直接终止这个客户端 socket。
			},
			{ socketPath: endpoint.socketPath, onNotification: turns.notify, requestTimeoutMs: 10000 },
		);
		const afterDrop = await state(threadId),
			pending = await terminals(threadId);
		await recoverDisconnectedChild(endpoint, threadId, "turn/interrupt", { threadId, turnId });
		await recoverDisconnectedChild(endpoint, threadId, "thread/backgroundTerminals/clean", { threadId });
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && ((await state(threadId)) !== "idle" || (await terminals(threadId)) > 0))
			await delay(100);
		const final = {
			afterDrop,
			pending,
			childState: await state(threadId),
			childTerminals: await terminals(threadId),
			parentState: await state(source),
			parentTerminals: await terminals(source),
		};
		assert.equal(final.childState, "idle");
		assert.equal(final.childTerminals, 0);
		assert.equal(final.parentTerminals, 0);
		assert.equal(final.parentState, "idle");
		console.log(JSON.stringify(final));
	} finally {
		release.resolve();
		loopback.hold = undefined;
	}
}
