// 此探针只由本地模型桩调用，原生 thread/fork 不能替代受管首发准入。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { captureCodexFork } from "../src/hot-fork/codex.ts";
import { readNativeToolProfile } from "../src/hot-fork/tool-profile.ts";
import { modelPrefix, sameCacheKey } from "./hot-fork-loopback.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const short = (data) => sha(data).slice(0, 16);
const normalized = (items) =>
	items.map((item) => {
		if (item.type !== "message" && !(item.type === "additional_tools" && item.role === "developer")) return item;
		const { id, ...rest } = item;
		return rest;
	});
function sameHistory(expected, actual) {
	const a = normalized(expected),
		b = normalized(actual);
	const difference = a.findIndex((item, i) => !equal(item, b[i]));
	if (difference !== -1 || a.length !== b.length) {
		const i = difference === -1 ? Math.min(a.length, b.length) : difference;
		const keys = [...new Set([...Object.keys(a[i] ?? {}), ...Object.keys(b[i] ?? {})])].filter(
			(k) => !equal(a[i]?.[k], b[i]?.[k]),
		);
		throw Error("分身缺少父历史或发生漂移 " + JSON.stringify({ index: i, type: a[i]?.type, role: a[i]?.role, keys }));
	}
}
function identities(items) {
	return items.filter((item) => item.type === "function_call" || item.type === "function_call_output");
}
// 父模型末次请求的完整输入 + 它实际发出的最后一条响应构成截止点。保留 call_id 和参数。
export function compareBoundary(parent, reply, child, pending = false, parentAfter) {
	assert.equal(child.input.at(-1)?.role, "user");
	const prefix = child.input.slice(0, -1),
		end = parent.input.length;
	sameHistory(parent.input, prefix.slice(0, end));
	const previous = identities(parent.input);
	const calls = previous.filter((item) => item.type === "function_call");
	assert.equal(previous.length, calls.length * 2);
	for (const [i, item] of calls.entries()) {
		assert(item.call_id && item.name === "exec_command");
		assert(
			previous[2 * i] === item &&
				previous[2 * i + 1]?.type === "function_call_output" &&
				previous[2 * i + 1]?.call_id === item.call_id,
		);
	}
	const boundary = prefix[end];
	const issued = Array.isArray(reply) ? reply : [reply];
	let completed = calls.length;
	if (pending) {
		const part = prefix.slice(end, end + 2 * issued.length);
		const resolved = identities(parentAfter?.input ?? []).filter((x) => x.type === "function_call_output");
		const actual = part.filter((x) => x.type === "function_call");
		const returned = part.filter((x) => x.type === "function_call_output");
		assert.equal(actual.length, issued.length, "未保留全部父调用");
		assert.equal(returned.length, issued.length, "未保留对应输出");
		assert.equal(new Set(issued.map((x) => x.call_id)).size, issued.length);
		let cancelled = 0;
		for (const [i, expected] of issued.entries()) {
			const item = actual[i];
			assert(
				expected.type === "function_call" &&
					expected.call_id &&
					expected.name === "exec_command" &&
					item.name === expected.name &&
					item.arguments === expected.arguments &&
					item.call_id === expected.call_id,
				"未保留在途调用",
			);
			const out = returned.find((x) => x.call_id === item.call_id);
			assert(out && part.indexOf(item) < part.indexOf(out), "在途结果没有原调用");
			if (/aborted/i.test(out.output)) cancelled++;
			else {
				assert(
					equal(
						out,
						resolved.find((x) => x.call_id === item.call_id),
					),
					"部分返回值与父真实结果不符",
				);
				completed++;
			}
		}
		assert(cancelled > 0, "未观察到在途调用的中止项");
	} else {
		assert(reply.type === "message" && reply.role === "assistant" && reply.content.length > 0);
		assert(
			boundary?.role === "assistant" &&
				equal(
					boundary.content.map((x) => x.text),
					reply.content.map((x) => x.text),
				),
			"未保留完整的父末次回答",
		);
	}
	const extra = prefix.slice(end + (pending ? 2 * issued.length : 1));
	// 仅识别本实验中出现的原生后缀，权限更新、摘要和未知开发者指令都不得混入。
	const notices = extra.map((item) => {
		assert(
			item.type === "message" && item.content?.length === 1 && item.content[0].type === "input_text",
			"无法核实截点后消息",
		);
		const text = item.content[0].text;
		if (
			pending &&
			(item.role === "developer" || item.role === "user") &&
			/^<turn_aborted>\nThe (?:previous turn was interrupted|user interrupted the previous turn) on purpose\. [^<>]+\n<\/turn_aborted>$/u.test(
				text,
			)
		)
			return "aborted";
		if (item.role === "developer" && text === "<collaboration_mode></collaboration_mode>") return "empty_mode";
		if (
			item.role === "developer" &&
			text === "<tools>\nAdded deferred tool namespaces:\n- goals: Tools in the goals namespace.\n</tools>"
		)
			return "deferred_goals";
		throw Error("截止点之后混入未识别历史");
	});
	assert(!JSON.stringify(prefix).includes("BOUNDARY_LATER_INPUT"));
	const shape = modelPrefix(parent),
		childShape = modelPrefix(child);
	const sameTools = equal(shape.tools, childShape.tools);
	const sameInstructions = equal(shape.instructions, childShape.instructions);
	const sameSystemPrefix = equal(
		shape.instructions,
		modelPrefix({ ...child, input: child.input.slice(0, end) }).instructions,
	);
	assert(sameSystemPrefix, "截止点前的系统指导不一致");
	assert(sameTools, "分身工具声明发生变化");
	if (parent.instructions != null) assert(sameInstructions, "系统指导发生变化");
	assert(parent.model && parent.model === child.model);
	assert.equal(parent.service_tier, child.service_tier);
	assert.equal(sameCacheKey(parent, child), true, "父子缓存键缺失或不一致");
	return {
		parentItems: end,
		completedTools: completed,
		pendingAborted: pending,
		added: extra.length,
		notices,
		addedDeveloper: extra.filter((x) => x.role === "developer").length,
		sameSystemPrefix,
		equalPrefix: true,
		literal: equal(parent.input, prefix.slice(0, end)),
		sameTools,
		sameInstructions,
		sameCacheKey: sameCacheKey(parent, child),
		model: parent.model,
		route: "loopback",
		cache: "unmeasured",
	};
}

export function childInput(mock, marker) {
	const candidates = mock.inputs.filter(
		(b) => b.input.at(-1)?.role === "user" && JSON.stringify(b.input.at(-1)).includes(marker),
	);
	assert.equal(candidates.length, 1, "子首请求次数不符");
	return candidates[0];
}

// 仅在实验的合成 shell 内等待原生调用进入指定在途边界。看板 Hook 与控制连接不持有此等待。
export function holdTools(threadId) {
	const gates = [Promise.withResolvers(), Promise.withResolvers()];
	const invoked = new Set();
	let overlap = false;
	return {
		accept(step, id, response) {
			if (id !== threadId || invoked.has(step) || !gates[step]) return response.writeHead(409).end();
			invoked.add(step);
			gates[step].resolve(response);
		},
		async capture(capture) {
			for (const [i, gate] of gates.entries()) {
				let timer;
				try {
					const res = await Promise.race([
						gate.promise,
						new Promise((_, reject) => {
							timer = setTimeout(() => reject(Error("未到达第 " + (i + 1) + " 次工具调用")), 25000);
						}),
					]);
					try {
						await capture(i);
						if (i === 0) overlap = invoked.size === 2;
					} finally {
						res.end("ok");
					}
				} finally {
					clearTimeout(timer);
				}
			}
			assert.equal(invoked.size, 2);
		},
		get overlap() {
			return overlap;
		},
		release() {
			for (const gate of gates)
				void gate.promise.then((res) => {
					if (!res.writableEnded) res.end();
				});
		},
	};
}

async function waitIdle(port, threadId) {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const { thread } = await port.request("thread/read", { threadId, includeTurns: false });
		if (thread.status.type === "idle") return;
		await delay(100);
	}
	throw Error("合成父轮未及时完成");
}

// 只在隔离 TUI 内运行。观察原生 fork 本身，不伪造生产端的热度或“仍属同一代”。
export async function measureManagedCapture({
	source,
	port,
	turns,
	mock,
	controlOnly,
	events,
	scenario,
	transcript,
	advance,
	parentEffect,
	sideEffect,
	markerValue,
	key,
	log,
}) {
	const threadId = source.session.thread.id;
	assert(mock && source.session.modelProvider === "loopback");
	const raw = readFileSync(transcript);
	assert(sha(raw) === source.transcriptDigest && source.responseId);
	const snapshots = [];
	const parallel = scenario === "parallel";
	const inFlight = scenario === "in-flight" || parallel;
	assert(["manual", "auto", "in-flight", "parallel"].includes(scenario));
	const last = mock.inputs.find((b) => mock.replies.get(b)?.id === source.responseId);
	const initialRequests = mock.inputs.length;
	assert.equal(mock.replies.get(last)?.id, source.responseId);
	const fork = async (parent, turnId, step) => {
		const since = performance.now(),
			startCount = mock.inputs.length;
		const child = await captureCodexFork(
			port,
			source.session,
			inFlight ? undefined : source.turnId,
			false,
			undefined,
			{
				parent: source.autoCompactTokenLimit ?? null,
				child:
					scenario === "auto"
						? source.lastRequest.inputTokens + source.lastRequest.outputTokens + 8192
						: undefined,
			},
		);
		const receipt = performance.now();
		snapshots.push({ child, parent, turnId, step, wait: receipt - since });
		assert.equal(child.thread.forkedFromId, threadId);
		if (inFlight) assert.equal(mock.inputs.length, startCount);
	};
	let hook, gate, capture;
	try {
		if (inFlight) {
			gate = holdTools(threadId);
			mock.toolGate = gate.accept;
			await Promise.all([
				advance(),
				gate.capture(async (i) => {
					const observe = () => port.request("thread/read", { threadId, includeTurns: true });
					let current = await observe(),
						active = current.thread.turns.at(-1);
					if (parallel && i === 1) {
						const until = Date.now() + 5000;
						const returned = () =>
							active?.items?.some((item) => item.type === "commandExecution" && item.status === "completed");
						while (!returned() && Date.now() < until) {
							await delay(50);
							current = await observe();
							active = current.thread.turns.at(-1);
						}
						assert(returned(), "未观察到同响应首个工具完成");
					}
					assert.equal(current.thread.status.type, "active");
					assert(active?.id && active.id !== source.turnId);
					if (i) assert.equal(active.id, snapshots[0].turnId);
					const parent = mock.inputs.at(-1);
					assert.equal(mock.replies.get(parent).output[0].name, "exec_command");
					await fork(parent, active.id, i);
				}),
			]);
		} else {
			const done = Promise.withResolvers();
			let pre, post, error;
			const trigger = scenario === "auto" ? "automatic_context_window_compaction" : "manual_compact_command";
			let preCount = 0,
				postCount = 0;
			mock.compaction = (event) => {
				if (event.identity?.nativeSessionId !== threadId) return;
				if (event.event === "main_agent_conversation_context_compaction_started") {
					preCount++;
					if (pre) return;
					const at = performance.now();
					pre = { at, id: event.compactId, trigger: event.trigger };
					// 不等待 fork。即使捕获失败也先让父进程正常完成压缩。
					if (!controlOnly)
						capture = fork(last, source.turnId, 0).catch((reason) => {
							error = reason;
						});
					pre.returned = performance.now();
				}
				if (event.event === "main_agent_conversation_context_compaction_completed") {
					postCount++;
					post = { at: performance.now(), id: event.compactId, trigger: event.trigger };
					done.resolve();
				}
			};
			if (scenario === "manual") await port.request("thread/compact/start", { threadId });
			else await advance();
			let timer;
			try {
				await Promise.race([
					done.promise,
					new Promise((_, reject) => {
						timer = setTimeout(() => reject(Error("缺少 PostCompact")), 30000);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
			await capture;
			if (error) throw error;
			assert(
				pre &&
					pre.id &&
					pre.id !== source.turnId &&
					pre.id === post?.id &&
					pre.trigger === trigger &&
					post.trigger === trigger,
				"真实压缩 Hook 起止或触发来源不可信",
			);
			assert.equal(preCount, 1);
			assert.equal(postCount, 1);
			hook = {
				turn: short(pre.id),
				trigger,
				handlerMs: +(pre.returned - pre.at).toFixed(3),
				postMs: +(post.at - pre.at).toFixed(1),
			};
		}
		await waitIdle(port, threadId);
		const updated = readFileSync(transcript);
		assert(raw.equals(updated.subarray(0, raw.length)), "压缩前的物理前缀已改写");
		const generation = updated
			.toString("utf8")
			.trim()
			.split("\n")
			.map(JSON.parse)
			.filter((x) => x.type === "compacted").length;
		assert.equal(generation, source.generation + (inFlight ? 0 : 1));
		assert.equal(new Set(snapshots.map((x) => x.child.thread.id)).size, controlOnly ? 0 : inFlight ? 2 : 1);
		// 从启动父轮到第一次发送子请求之间，只有父工具/压缩相关的模型请求。
		const inputs = mock.inputs.slice(initialRequests);
		const expectedParentCalls = parallel ? 2 : inFlight ? 3 : scenario === "auto" ? 2 : 1;
		assert.equal(inputs.length, expectedParentCalls, "父轮之外出现额外模型请求");
		if (inFlight) {
			assert.equal(snapshots[0].parent, inputs[0]);
			assert.equal(snapshots[1].parent, inputs[parallel ? 0 : 1]);
			assert(JSON.stringify(inputs[1].input).includes("WAIT_NEXT_PARENT"));
		} else if (scenario === "auto")
			assert(JSON.stringify(inputs.at(-1).input.at(-1)).includes("BOUNDARY_LATER_INPUT"));
		const ingests = events.length;
		const parentCount = inFlight ? 2 : 1;
		const parentCalls = () => readFileSync(parentEffect, "utf8").trim().split("\n");
		assert.deepEqual(parentCalls(), Array(parentCount).fill(threadId));
		const checkParent = async () => {
			const { thread } = await port.request("thread/read", { threadId, includeTurns: false });
			assert.equal(thread.status.type, "idle");
			assert.deepEqual(parentCalls(), Array(parentCount).fill(threadId));
			assert.equal(events.length, ingests);
			assert(updated.equals(readFileSync(transcript)), "子活动改写了父转录");
		};
		if (controlOnly) {
			await checkParent();
			log({
				scenario,
				controlOnly,
				version: source.config.version,
				parent: short(threadId),
				turn: short(source.turnId),
				generation: source.generation,
				afterGeneration: generation,
				parentCalls: parentCount,
				initialRequests: 0,
				hook,
			});
			return;
		}
		const effects = [];
		for (const { child, parent, turnId, step, wait } of snapshots) {
			const id = child.thread.id;
			const catalog = await readNativeToolProfile(port, id, false);
			assert.equal(catalog.tools, source.config.tools);
			const marker = "PROBE_" + scenario + "_" + step;
			const send = (text) => turns.send(port, child, text, AbortSignal.timeout(30000));
			const before = mock.inputs.length;
			const first = await send("MANAGED_SHELL_CHECK " + marker);
			assert(!first.compacted && first.threadId === id && first.requests.length === 2);
			assert.equal(mock.inputs.length - before, 2);
			const body = childInput(mock, marker);
			const responses = mock.replies.get(parent).output;
			const result = compareBoundary(parent, parallel ? responses : responses[0], body, inFlight, inputs.at(-1));
			if (inFlight && result.completedTools !== step)
				log({
					scenario,
					version: source.config.version,
					parent: short(threadId),
					child: short(id),
					turn: short(turnId),
					parentCompleted: step,
					issuedTogether: responses.length,
					overlap: gate.overlap,
					verified: false,
					localRequests: mock.inputs.length,
					...result,
				});
			assert.equal(result.completedTools, inFlight ? step : 1, "原生父工具完成数与子历史不符");
			assert(first.text.includes(key) && first.text.includes(markerValue));
			const more = await send("Repeat your last reply. No tools.");
			assert(
				!more.compacted && more.requests.length === 1 && more.text.includes(markerValue) && more.text.includes(key),
			);
			assert(more.threadId === id && more.turnId !== first.turnId);
			effects.push(id);
			assert.deepEqual(readFileSync(sideEffect, "utf8").trim().split("\n"), effects);
			await checkParent();
			log({
				scenario,
				version: source.config.version,
				protocol: source.config.protocol,
				parent: short(threadId),
				child: short(id),
				turn: short(turnId),
				lastCompleted: short(source.turnId),
				lastResponse: short(source.responseId),
				prefixBytes: raw.length,
				digest: source.transcriptDigest.slice(0, 16),
				generation: source.generation,
				afterGeneration: generation,
				hook,
				waitMs: +wait.toFixed(1),
				captureRequests: 0,
				firstRequests: first.requests.length,
				firstTurn: short(first.turnId),
				lastActiveResponse: short(mock.replies.get(parent).id),
				completed: !inFlight,
				...(parallel ? { overlap: gate.overlap, issuedTogether: 2 } : {}),
				continued: true,
				parentCalls: parentCount,
				childCalls: 1,
				extraIngests: 0,
				childCompacted: false,
				...result,
			});
		}
	} finally {
		gate?.release();
		delete mock.toolGate;
		delete mock.compaction;
		await capture;
		await Promise.all(
			snapshots.map(async ({ child }) => {
				const id = child.thread.id;
				try {
					await port.request("thread/backgroundTerminals/clean", { threadId: id });
				} finally {
					await port.request("thread/unsubscribe", { threadId: id });
				}
			}),
		);
	}
}
