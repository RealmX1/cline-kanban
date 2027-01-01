import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { captureCodexFork, codexSession } from "../src/hot-fork/codex.ts";
import { declaresTool, modelPrefix, sameCacheKey } from "./hot-fork-loopback.mjs";

const prefix = (body) =>
	body.input.slice(0, -1).map((item) => {
		if (item.type !== "message") return item;
		const { id, ...rest } = item;
		return rest;
	});
export async function boundaries({ start, turns, port, mock, phase }) {
	const active = await start();
	const threadId = active.thread.id;
	const send = (target, text) => turns.send(port, target, text, AbortSignal.timeout(15000));
	const rpc = (source) => captureCodexFork(port, source);
	const seed = await send(active, "BOUNDARY_SEED");
	const count = mock.inputs.length;
	const fixed = codexSession.parse(
		await port.request("thread/fork", {
			threadId,
			lastTurnId: seed.turnId,
			cwd: active.cwd,
			model: active.model,
			modelProvider: active.modelProvider,
			approvalsReviewer: active.approvalsReviewer,
			config: { model_reasoning_effort: active.reasoningEffort },
			excludeTurns: true,
			sandbox: "workspace-write",
			approvalPolicy: "on-request",
			deferGoalContinuation: true,
		}),
	);
	const direct = await Promise.all([0, 1].map(() => captureCodexFork(port, active, seed.turnId)));
	const viaSeed = await Promise.all([rpc(fixed), rpc(fixed)]);
	assert.equal(new Set([active, fixed, ...direct, ...viaSeed].map((s) => s.thread.id)).size, 6);
	assert.equal(mock.inputs.length, count);
	const request = (marker) => {
		const found = mock.inputs.filter(
			(b) => b.input.at(-1)?.role === "user" && JSON.stringify(b.input.at(-1)).includes(marker),
		);
		assert.equal(found.length, 1);
		return found[0];
	};
	const copies = [];
	for (const x of [...direct, ...viaSeed]) {
		await send(x, "PAIR_" + copies.length);
		const body = request("PAIR_" + copies.length);
		assert(JSON.stringify(body.input).includes("BOUNDARY_SEED"));
		copies.push(body);
	}
	const compare = (a, b) => ({
		projected: isDeepStrictEqual(prefix(a), prefix(b)),
		literal: isDeepStrictEqual(a.input.slice(0, -1), b.input.slice(0, -1)),
		tools: isDeepStrictEqual(modelPrefix(a).tools, modelPrefix(b).tools),
		instructions: isDeepStrictEqual(modelPrefix(a).instructions, modelPrefix(b).instructions),
	});
	console.log(
		JSON.stringify({
			direct: compare(...copies),
			viaSeed: compare(copies[2], copies[3]),
			between: compare(copies[0], copies[2]),
		}),
	);
	for (const copy of copies.slice(1)) {
		const same = compare(copies[0], copy);
		assert(same.projected && same.instructions && same.tools);
		assert(declaresTool(copy, "fixture_read"));
	}
	console.log(
		JSON.stringify(
			copies.map((b) => ({
				tool: declaresTool(b, "fixture_read"),
				messages: prefix(b).length,
				cacheKey: sameCacheKey(b, copies[0]),
				parentKey: sameCacheKey(b, request("BOUNDARY_SEED")),
			})),
		),
	);
	for (const [index, target] of [...direct, ...viaSeed].entries()) {
		let calls = 0;
		mock.tool = async (p) => {
			assert.equal(p.threadId, target.thread.id);
			calls++;
			return { success: true, contentItems: [{ type: "inputText", text: "CHILD_RESULT_" + index }] };
		};
		const reply = await send(target, "Use fixture_read CHILD_" + index);
		console.log(JSON.stringify({ index, calls, continued: reply.text.includes("CHILD_RESULT_" + index) }));
		assert(calls === 1 && reply.text.includes("CHILD_RESULT_" + index));
	}
	const pending = [];
	mock.tool = async (p) => {
		assert.equal(p.threadId, threadId);
		pending.push(await rpc(active));
		return { success: true, contentItems: [{ type: "inputText", text: "PARENT_RETURN_" + pending.length }] };
	};
	const previous = await send(active, "Use fixture_read TWICE");
	mock.tool = null;
	assert.equal(pending.length, 2);
	for (const [i, target] of pending.entries()) {
		await send(target, "AT_BOUNDARY_" + i);
		const content = JSON.stringify(request("AT_BOUNDARY_" + i).input);
		const record = {
			i,
			first: content.includes("PARENT_RETURN_1"),
			second: content.includes("PARENT_RETURN_2"),
			aborted: content.includes("aborted"),
		};
		console.log(JSON.stringify(record));
		assert.equal(record.first, i === 1);
		assert(!record.second && record.aborted);
	}
	// Hook 只提交一次无推理捕获，立即返还主会话。压缩结束后在 Hook 之外收取结果。
	async function compact(target, automatic) {
		const source = target.thread.id;
		const done = Promise.withResolvers();
		let creation,
			returnedAt,
			preAt,
			postAt,
			receiptAt,
			hookCalls = 0;
		let cutoff = automatic ? null : previous.turnId;
		mock.onHook = (event) => {
			if (event.thread !== source) return;
			if (event.name === "PreCompact") {
				hookCalls++;
				if (creation) return;
				preAt = performance.now();
				if (!cutoff) throw Error("missing completed cutoff");
				const fork = () => captureCodexFork(port, target, phase === "unpinned" ? undefined : cutoff);
				creation = (phase === "after-post" ? done.promise.then(fork) : fork()).then((child) => {
					receiptAt = performance.now();
					return child;
				});
				void creation.catch(() => {});
				returnedAt = performance.now();
			}
			if (event.name === "PostCompact") {
				postAt = performance.now();
				done.resolve();
			}
		};
		if (automatic) {
			cutoff = (await send(target, "AUTO_COMPACT_BEGIN")).turnId;
			await send(target, "AUTO_COMPACT_NEXT");
		} else await port.request("thread/compact/start", { threadId: source });
		const timer = setTimeout(() => done.reject(Error("No PostCompact")), 15000);
		try {
			await done.promise;
		} finally {
			clearTimeout(timer);
			mock.onHook = null;
		}
		assert(!mock.error && creation && hookCalls === 1);
		const captured = await creation;
		assert(captured.thread.forkedFromId === source && captured.thread.id !== source);
		const marker = automatic ? "AFTER_AUTO_COMPACT" : "AFTER_COMPACT";
		try {
			const reply = await send(captured, marker);
			const body = JSON.stringify(request(marker).input);
			const retained = automatic
				? body.includes("AUTO_OLD_REPLY")
				: body.includes("PARENT_RETURN_1") && body.includes("PARENT_RETURN_2");
			const childHooks = mock.hooks.filter((e) => e.thread === captured.thread.id);
			const result = {
				trigger: automatic ? "auto" : "manual",
				pinned: phase !== "unpinned",
				phase,
				hookCalls,
				handlerMs: returnedAt - preAt,
				forkMs: receiptAt - preAt,
				postMs: postAt - preAt,
				retained,
				childCompacted: reply.compacted,
				identityIsolated: childHooks.length > 0 && childHooks.every((e) => e.isolated),
			};
			console.log(JSON.stringify(result));
			assert(result.identityIsolated && !body.includes("CHILD_RESULT_"));
			if (phase !== "unpinned") assert(retained && !reply.compacted);
			if (phase === "after-post") assert(receiptAt >= postAt);
			return result;
		} finally {
			await port.request("thread/unsubscribe", { threadId: captured.thread.id });
		}
	}
	const events = mock.hooks.filter((h) => [...direct, ...viaSeed, ...pending].some((x) => x.thread.id === h.thread));
	assert(events.length && events.every((h) => h.isolated));
	console.log(JSON.stringify({ isolatedHooks: events.length, events: [...new Set(events.map((h) => h.name))] }));
	await compact(active, false);
	const auto = await start({ model_auto_compact_token_limit: 12000 });
	await compact(auto, true);
}
// 只给隔离 /responses 桩设置用量。在同一父截止点比较继承阈值与临时覆盖，不改变父配置。
export async function compareLimits({ start, turns, port, mock, profile, input }) {
	assert(mock);
	mock.reportedSeedTokens = input;
	const parent = await start();
	const signal = AbortSignal.timeout(45000);
	const send = (session, text) => turns.send(port, session, text, signal);
	const seed = await send(parent, "AUTO_COMPACT_BEGIN");
	assert.equal(seed.requests[0].inputTokens, input);
	const original = (await port.request("config/read", { cwd: parent.cwd })).config;
	const limit = original.model_auto_compact_token_limit ?? null;
	const window = mock.nativeWindow;
	assert(Number.isSafeInteger(window) && window > 0);
	for (const adjust of [false, true]) {
		const override = profile === "--kanban-window" ? input + seed.requests[0].outputTokens + 8192 : window;
		// 对照原生协议的极限，不走产品能力准入。超出真实窗口只记拒绝。
		if (adjust && override > window) {
			console.log(JSON.stringify({ profile, input, window, version: port.serverVersion, insufficient: true }));
			continue;
		}
		const branch = await captureCodexFork(port, parent, seed.turnId, false, undefined, {
			parent: limit,
			child: adjust ? override : undefined,
		});
		try {
			const text = "POST_FORK_" + Number(adjust);
			const reply = await send(branch, text);
			const request = mock.inputs.findLast((body) => JSON.stringify(body.input.at(-1)).includes(text));
			assert(request);
			const retained = JSON.stringify(request.input).includes("AUTO_OLD_REPLY");
			const hooks = mock.hooks.filter((h) => h.thread === branch.thread.id && h.name === "PreCompact").length;
			console.log(
				JSON.stringify({
					profile,
					input,
					window,
					limit,
					version: port.serverVersion,
					adjust,
					compacted: reply.compacted,
					retained,
					hooks,
				}),
			);
		} finally {
			await port.request("thread/unsubscribe", { threadId: branch.thread.id });
		}
	}
	const after = await send(parent, "AUTO_COMPACT_NEXT");
	const config = (await port.request("config/read", { cwd: parent.cwd })).config;
	assert.equal(config.model_auto_compact_token_limit ?? null, limit);
	console.log(JSON.stringify({ parentCompacted: after.compacted, configUnchanged: true }));
}
