import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { captureCodexFork, codexSession } from "../src/hot-fork/codex.ts";
import { declaresTool, modelPrefix } from "./hot-fork-loopback.mjs";

const prefix = (body) =>
	body.input.slice(0, -1).map((item) => {
		if (item.type !== "message") return item;
		const { id, ...rest } = item;
		return rest;
	});
export async function boundaries({ start, turns, port, mock }) {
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
	const direct = await Promise.all([0,1].map(() => captureCodexFork(port,active,seed.turnId)));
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
		tools: isDeepStrictEqual(modelPrefix(a).tools,modelPrefix(b).tools),
		instructions: isDeepStrictEqual(modelPrefix(a).instructions,modelPrefix(b).instructions),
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
		assert(declaresTool(copy,"fixture_read"));
	}
	console.log(
		JSON.stringify(
			copies.map((b) => ({
				tool: declaresTool(b,"fixture_read"),
				messages: prefix(b).length,
				cacheKey: b.prompt_cache_key === copies[0].prompt_cache_key,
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
	await send(active, "Use fixture_read TWICE");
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
	const done = Promise.withResolvers();
	let captured, elapsed;
	mock.onHook = async (event) => {
		if (event.thread !== threadId) return;
		if (event.name === "PreCompact") {
			const t = performance.now();
			const creation = rpc(active);
			captured = await Promise.race([creation, new Promise((r) => setTimeout(r, 500, null).unref())]);
			if (!captured)
				void creation
					.then((child) => port.request("thread/unsubscribe", { threadId: child.thread.id }))
					.catch(() => {});
			elapsed = performance.now() - t;
		}
		if (event.name === "PostCompact") done.resolve();
	};
	await port.request("thread/compact/start", { threadId });
	const timer = setTimeout(() => done.reject(Error("No PostCompact")), 12000);
	try {
		await done.promise;
	} finally {
		clearTimeout(timer);
	}
	assert(!mock.error);
	assert(captured);
	await send(captured, "AFTER_COMPACT");
	const body = JSON.stringify(request("AFTER_COMPACT").input);
	const events = mock.hooks.filter((h) =>
		[...direct, ...viaSeed, ...pending, captured].some((x) => x.thread.id === h.thread),
	);
	assert(events.length && events.every((h) => h.isolated));
	console.log(JSON.stringify({ isolatedHooks: events.length, events: [...new Set(events.map((h) => h.name))] }));
	console.log(
		JSON.stringify({
			manual: true,
			elapsed,
			retained: body.includes("PARENT_RETURN_1") && body.includes("PARENT_RETURN_2"),
		}),
	);
	assert(body.includes("PARENT_RETURN_1") && body.includes("PARENT_RETURN_2") && !body.includes("CHILD_RESULT_"));
}
