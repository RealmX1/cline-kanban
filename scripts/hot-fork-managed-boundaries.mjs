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
// 仅输出结构与摘要。保留数组顺序，避免把声明换序、调用或结果变化归为传输编号差异。
function itemShape(item) {
	if (!item) return null;
	const labels = ["message", "function_call", "function_call_output", "additional_tools", "reasoning"];
	const fields = {};
	for (const key of ["content", "arguments", "output", "call_id", "tools", "name"]) {
		if (item[key] === undefined) continue;
		const value = JSON.stringify(item[key]);
		fields[key] = { bytes: Buffer.byteLength(value), digest: short(value) };
	}
	return {
		type: labels.includes(item.type) ? item.type : "other",
		role: ["user", "developer", "assistant", "system"].includes(item.role) ? item.role : null,
		digest: short(JSON.stringify(item)),
		fields,
	};
}
export function historyDifference(expected, actual, recorded = []) {
	const a = normalized(expected),
		b = normalized(actual);
	const difference = a.findIndex((item, i) => !equal(item, b[i]));
	if (difference === -1 && a.length === b.length) return null;
	const index = difference === -1 ? Math.min(a.length, b.length) : difference;
	const left = a[index],
		right = b[index];
	const projection = normalized(recorded);
	const locate = (item) => (item ? projection.findIndex((row) => equal(row, item)) : -1);
	const moved = Boolean(left && right && equal(left, b[index + 1]) && equal(right, a[index + 1]));
	const kind = moved
		? "swap"
		: !right || equal(right, a[index + 1])
			? "missing"
			: !left || equal(left, b[index + 1])
				? "inserted"
				: "changed";
	const keys = ["role", "type", "content", "call_id", "name", "arguments", "output", "tools"].filter(
		(k) => !equal(left?.[k], right?.[k]),
	);
	const reordered = keys.filter((k) => {
		const sorted = (entries) => entries.map((v) => JSON.stringify(v)).sort();
		return Array.isArray(left?.[k]) && Array.isArray(right?.[k]) && equal(sorted(left[k]), sorted(right[k]));
	});
	const context = (items) => items.slice(Math.max(0, index - 1), index + 2).map(itemShape);
	return {
		index,
		kind,
		keys,
		reordered,
		parent: context(a),
		child: context(b),
		recordedAt: [locate(left), locate(right)],
	};
}
function identities(items) {
	return items.filter((item) => item.type === "function_call" || item.type === "function_call_output");
}
// 父模型末次请求的完整输入 + 它实际发出的最后一条响应构成截止点。保留 call_id 和参数。
export function compareBoundary(parent, reply, child, pending = false, parentAfter, recorded) {
	assert.equal(child.input.at(-1)?.role, "user");
	const prefix = child.input.slice(0, -1),
		end = parent.input.length;
	const difference = historyDifference(parent.input, prefix.slice(0, end), recorded);
	if (difference) throw Object.assign(Error("分身缺少父历史或发生漂移"), { difference });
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
// 控制端 commandExecution 已完成不等于 rollout 已写入结果。只允许原调用和原结果，不填充缺项。
export function matchesToolCut(records, turnId, issued, completed) {
	const started = records.filter((x) => x.type === "event_msg" && x.payload.type === "task_started");
	if (!started.length) return false;
	assert(started.length === 1 && started[0].payload.turn_id === turnId, "在途来源换代");
	assert(
		!records.some(
			(x) =>
				x.type === "compacted" ||
				(x.type === "event_msg" && ["task_complete", "turn_aborted"].includes(x.payload.type)),
		),
		"捕获期间父轮已闭合或压缩",
	);
	const items = records.filter((x) => x.type === "response_item").map((x) => x.payload);
	const calls = items.filter((x) => x.type === "function_call");
	const outputs = items.filter((x) => x.type === "function_call_output");
	const identifiers = issued.map((x) => x.call_id);
	assert(new Set(identifiers).size === issued.length && identifiers.every(Boolean), "原生调用不唯一");
	assert(
		new Set(completed).size === completed.length && completed.every((x) => identifiers.includes(x)),
		"控制端完成项不属于本轮",
	);
	assert(calls.length <= issued.length);
	for (const [i, x] of calls.entries()) {
		const expected = issued[i];
		assert(
			x.name === expected.name && x.arguments === expected.arguments && x.call_id === expected.call_id,
			"调用与真实响应不符",
		);
	}
	const returned = new Set();
	for (const x of outputs) {
		const call = calls.find((c) => c.call_id === x.call_id);
		assert(
			call &&
				items.indexOf(call) < items.indexOf(x) &&
				completed.includes(x.call_id) &&
				!returned.has(x.call_id) &&
				typeof x.output === "string" &&
				!/aborted/i.test(x.output),
			"完成结果不匹配",
		);
		returned.add(x.call_id);
	}
	return calls.length === issued.length && returned.size === completed.length;
}

// 仅测试端合成工具保持在途。真实 Hook 与生产主会话均不走这段等待。
async function waitForToolCut({ transcript, raw, issued, active, step, observe }) {
	const completedIds = (turn) =>
		turn.items.filter((x) => x.type === "commandExecution" && x.status === "completed").map((x) => x.id);
	const completed = completedIds(active);
	assert.equal(completed.length, step);
	const since = performance.now();
	const read = () => {
		const contents = readFileSync(transcript);
		assert(contents.subarray(0, raw.length).equals(raw));
		const newline = contents.lastIndexOf(10);
		if (newline < raw.length) return null;
		const suffix = contents.subarray(raw.length, newline + 1);
		const records = suffix.toString("utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
		return matchesToolCut(records, active.id, issued, completed) ? short(suffix) : null;
	};
	let digest = read();
	const immediate = Boolean(digest);
	while (!digest && performance.now() - since < 2500) {
		await delay(25);
		digest = read();
	}
	assert(digest, "原结果未写入，不允许以中止替代");
	const verify = async () => {
		const { thread } = await observe();
		const turn = thread.turns.at(-1);
		assert(thread.status.type === "active" && turn?.id === active.id);
		assert.deepEqual(completedIds(turn), completed);
		assert.equal(read(), digest, "捕获前后在途边界发生变化");
	};
	await verify();
	return {
		verify,
		evidence: {
			digest,
			immediate,
			issued: issued.map((x) => short(x.call_id)),
			completed: completed.map(short),
			waitMs: +(performance.now() - since).toFixed(1),
		},
	};
}

export async function measureManagedCapture({
	source,
	port,
	turns,
	mock,
	controlOnly,
	committedTools,
	deferred,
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
		snapshots.push({ child, parent, turnId, step, since, receipt, wait: receipt - since });
		assert.equal(child.thread.forkedFromId, threadId);
		if (inFlight) assert.equal(mock.inputs.length, startCount);
	};
	let hook, gate, capture, pre;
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
					const issued = mock.inputs
						.slice(initialRequests)
						.flatMap((b) => mock.replies.get(b).output)
						.filter((x) => x.type === "function_call");
					const cut = committedTools
						? await waitForToolCut({ transcript, raw, issued, active, step: i, observe })
						: null;
					await fork(parent, active.id, i);
					if (cut) {
						await cut.verify();
						snapshots.at(-1).cut = cut.evidence;
					}
				}),
			]);
		} else {
			const done = Promise.withResolvers();
			let post, error;
			const trigger = scenario === "auto" ? "automatic_context_window_compaction" : "manual_compact_command";
			let preCount = 0,
				postCount = 0;
			mock.compaction = (event) => {
				if (event.identity?.nativeSessionId !== threadId) return;
				if (event.event === "main_agent_conversation_context_compaction_started") {
					preCount++;
					if (pre) return;
					const at = performance.now();
					pre = { at, id: event.compactId, trigger: event.trigger, event };
					// 不等待 fork。即使捕获失败也先让父进程正常完成压缩。
					if (!controlOnly && !deferred)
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
				responseMs: +(pre.event.finished - pre.event.received).toFixed(3),
				handlerMs: +(pre.returned - pre.at).toFixed(3),
				postMs: +(post.at - pre.at).toFixed(1),
			};
		}
		await waitIdle(port, threadId);
		if (pre) {
			hook.idleMs = +(performance.now() - pre.at).toFixed(1);
			assert(Number.isFinite(hook.responseMs));
			// 对照策略只冻结闭合轮，父线程已压缩且空闲后才用 lastTurnId 派生。
			if (deferred) await fork(last, source.turnId, 0);
			if (!controlOnly) {
				hook.strategy = deferred ? "after_idle" : "at_pre";
				hook.sentMs = +(snapshots[0].since - pre.at).toFixed(1);
				hook.receiptMs = +(snapshots[0].receipt - pre.at).toFixed(1);
			}
		}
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
		for (const { child, parent, turnId, step, wait, cut } of snapshots) {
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
			const recorded = raw
				.toString("utf8")
				.trim()
				.split("\n")
				.map(JSON.parse)
				.filter((row) => row.type === "response_item")
				.map((row) => row.payload);
			let result;
			try {
				result = compareBoundary(
					parent,
					parallel ? responses : responses[0],
					body,
					inFlight,
					inputs.at(-1),
					recorded,
				);
			} catch (error) {
				if (error.difference)
					log({
						scenario,
						version: source.config.version,
						parent: short(threadId),
						child: short(id),
						turn: short(turnId),
						lastResponse: short(source.responseId),
						generation: source.generation,
						afterGeneration: generation,
						hook,
						verified: false,
						localRequests: mock.inputs.length,
						difference: error.difference,
					});
				throw error;
			}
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
				cut,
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
