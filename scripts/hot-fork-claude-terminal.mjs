// 仅合成 HOME + 回环。入口由隔离启动器传入本机 Claude 和打包 Hook，不能在用户 HOME 启动。
import pty from "node-pty";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { forkSession, getSessionMessages, deleteSession } from "@anthropic-ai/claude-agent-sdk";
import { classifyHookEventAsMainAgentConversationModelRequestDispatch as classify } from "../src/core/main-agent-conversation-model-request-dispatch-hook-event-classification.ts";
import { resolveSessionFacets } from "../src/core/session-activity.ts";
import { readClaudeBoundary } from "../src/hot-fork/claude-history.ts";
import { observeClaudeTaskParent } from "../src/hot-fork/claude-observation.ts";
import { TerminalSessionManager } from "../src/terminal/session-manager.ts";

const root = realpathSync(process.env.HOME);
assert(/^\/(?:private\/)?tmp\/kanban-claude-[a-zA-Z0-9]+$/.test(root));
assert.equal(process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT, root + "/ledger");
const cwd = join(root, "work"),
	config = join(root, ".claude");
mkdirSync(cwd);
mkdirSync(config);
const binary = realpathSync(process.env.KANBAN_CLAUDE_NATIVE_SESSION_TEST_BINARY);
const bundle = realpathSync(process.env.KANBAN_HOT_FORK_TEST_HOOK_BUNDLE);
const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const taskId = "b0001",
	workspaceId = "synthetic",
	model = "claude-sonnet-4-6",
	seed = randomUUID(),
	parentFile = randomUUID(),
	childFile = randomUUID();
const manager = new TerminalSessionManager();
const stopped = Promise.withResolvers(),
	exited = Promise.withResolvers();
const childTui = process.argv.includes("--child-terminal");
const parallel = process.argv.includes("--parallel");
const other = randomUUID();
if (parallel) writeFileSync(join(cwd, "other.txt"), other);
mkdirSync(join(root, "bin"));
symlinkSync(binary, join(root, "bin", "claude"));

const inFlight = Promise.withResolvers(),
	disconnected = Promise.withResolvers();
let terminalChild,
	childExit,
	ready,
	childCount = 0,
	cancelled = false;
async function closeChild() {
	if (!terminalChild) return;
	const local = terminalChild;
	terminalChild = undefined;
	let timer;
	try {
		local.kill();
		timer = setTimeout(() => local.kill("SIGKILL"), 2500);
		await childExit;
	} finally {
		clearTimeout(timer);
	}
}
async function waitFor(p, ms, message) {
	let timer;
	try {
		return await Promise.race([
			p,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(Error(message)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const events = [],
	requests = [],
	parentIds = new Set();
const prompt = "Read the local file requested in the tool call. " + seed;
writeFileSync(join(cwd, "parent.txt"), parentFile);
writeFileSync(join(cwd, "child.txt"), childFile);
writeFileSync(join(cwd, "CLAUDE.md"), "Synthetic test workspace. Only read the requested fixture.\n");
const env = {
	HOME: root,
	CLAUDE_CONFIG_DIR: config,
	TMPDIR: root,
	PATH: join(root, "bin") + ":" + process.env.PATH,
	SHELL: "/bin/sh",
	LANG: "en_US.UTF-8",
	TERM: "xterm-256color",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	DISABLE_AUTOUPDATER: "1",
	ANTHROPIC_API_KEY: "loopback-only",
};
const boundVersion = execFileSync(binary, ["--version"], { env, cwd, encoding: "utf8", timeout: 5000 }).split(" ")[0];
assert.match(boundVersion, /^\d+\.\d+\.\d+$/);
const meta = {
	theme: "dark",
	hasCompletedOnboarding: true,
	lastOnboardingVersion: boundVersion,
	customApiKeyResponses: { approved: ["loopback-only"], rejected: [] },
	projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
};
writeFileSync(join(config, ".claude.json"), JSON.stringify(meta));
const server = createServer(async (req, res) => {
	let data = "";
	for await (const chunk of req) data += chunk;
	if (req.url === "/child") {
		const payload = JSON.parse(data);
		assert.equal(payload.session_id, children[0]);
		assert.equal(payload.hook_event_name, "Stop");
		childCount++;
		res.writeHead(200).end();
		ready.resolve();
		return;
	}
	if (req.url.startsWith("/api/trpc/hooks.ingest")) {
		const hook = JSON.parse(data)["0"];
		const name = hook.metadata?.hookEventName?.toLowerCase() ?? "";
		const identity = hook.agentNativeConversationSessionIdentity;
		const summary = manager.getSummary(taskId);
		assert.equal(hook.taskId, taskId);
		assert.equal(hook.hookRuntimeSessionIncarnationId, summary.runtimeSessionIncarnationId);
		events.push([hook.event, name]);
		if (identity) {
			parentIds.add(identity.nativeSessionId);
			manager.applyAgentNativeConversationSessionIdentity(taskId, identity);
		}
		const kind = classify({
			event: hook.event,
			normalizedHookEventName: name,
			hookEventFiredInsideSubagentContext: false,
			sessionFacetsBeforeTransition: resolveSessionFacets(summary),
		});
		if (kind)
			manager.recordMainAgentConversationModelRequestDispatch(
				taskId,
				kind,
				undefined,
				hook.hookEventCapturedAtEpochMs,
			);
		if (hook.event === "to_review" && name === "stop") {
			manager.transitionToReview(taskId, "hook");
			stopped.resolve();
		}
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify([{ result: { data: { ok: true } } }]),
		);
		return;
	}
	if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
		res.writeHead(404).end();
		return;
	}
	const { messages, tools, model: actual, system } = JSON.parse(data);
	const input = JSON.stringify(messages);
	const main = input.includes(seed) && actual === model;
	const branch = input.includes("SYNTHETIC_CHILD");
	const value = branch ? childFile : parentFile;
	const call = main && !input.includes(value);
	const index = requests.length + 1;
	if (index > 12) {
		res.writeHead(422).end();
		return;
	}
	const id = "msg_" + index;
	if (input.includes("STOP_SYNTHETIC_CHILD")) {
		requests.push({ main, branch, held: true });
		res.once("close", () => disconnected.resolve());
		inFlight.resolve();
		return;
	}
	requests.push({
		main,
		branch,
		call,
		id,
		actual,
		parentResult: input.includes(parentFile) && (!parallel || input.includes(other)),
		childResult: input.includes(childFile),
		blocks: system?.map((b) => b.text),
		system: hash(system ?? null),
		tools: hash(tools ?? null),
		count: tools?.length,
		first: hash(messages[0]),
		scratch: JSON.stringify(system ?? null).includes("scratchpad"),
		history: messages,
	});
	res.writeHead(200, { "content-type": "text/event-stream" });
	const emit = (type, v) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...v }) + "\n\n");
	emit("message_start", {
		message: {
			type: "message",
			id,
			model: actual,
			role: "assistant",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: {
				input_tokens: 60 + index,
				cache_creation_input_tokens: 200,
				cache_read_input_tokens: 512 * index,
				output_tokens: 5,
			},
		},
	});
	emit("content_block_start", {
		index: 0,
		content_block: call
			? { type: "tool_use", id: "toolu_" + index, name: "Read", input: {} }
			: { type: "text", text: "" },
	});
	emit("content_block_delta", {
		index: 0,
		delta: call
			? {
					type: "input_json_delta",
					partial_json: JSON.stringify({ file_path: join(cwd, branch ? "child.txt" : "parent.txt") }),
				}
			: { type: "text_delta", text: "DONE" },
	});
	emit("content_block_stop", { index: 0 });
	if (call && !branch && parallel) {
		emit("content_block_start", {
			index: 1,
			content_block: { type: "tool_use", id: "other_" + index, name: "Read", input: {} },
		});
		emit("content_block_delta", {
			index: 1,
			delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: join(cwd, "other.txt") }) },
		});
		emit("content_block_stop", { index: 1 });
	}
	emit("message_delta", {
		delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
		usage: { output_tokens: 5 },
	});
	emit("message_stop", {});
	res.end();
});
const settings = ["--setting-sources", "", "--strict-mcp-config", "--model", model];
const children = [];
let started = false;
try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = String(server.address().port);
	env.ANTHROPIC_BASE_URL = "http://127.0.0.1:" + port;
	Object.assign(process.env, env, {
		KANBAN_RUNTIME_HOST: "127.0.0.1",
		KANBAN_RUNTIME_PORT: port,
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(root, "ledger"),
	});
	process.argv[1] = bundle;
	process.execArgv = [];
	manager.attach(taskId, { onState: () => {}, onExit: () => exited.resolve(), onOutput: () => {} });
	await manager.startTaskSession({
		taskId,
		workspaceId,
		agentId: "claude",
		taskAgentPermissionMode: "ask_for_every_tool_use",
		binary: "claude",
		args: settings,
		cwd,
		prompt,
		env,
	});
	started = true;
	await waitFor(
		Promise.race([
			stopped.promise,
			exited.promise.then(() => {
				throw Error("Claude exited");
			}),
		]),
		35000,
		"Stop missing",
	);
	await delay(180);
	const first = await observeClaudeTaskParent(manager, taskId);
	assert.equal(first.version, boundVersion);
	assert.equal(first.executable, binary);
	const parent = first.boundary.parentId;
	assert(parentIds.size === 1 && parentIds.has(parent));
	const main = requests.filter((r) => r.main);
	assert(main.length === 2 && main[0].call && main[1].parentResult && !main[1].call);
	const count = requests.length,
		ingests = events.length;
	const original = await getSessionMessages(parent, { dir: cwd });
	assert.deepEqual(readClaudeBoundary(parent, original).boundary, first.boundary);
	const { sessionId: child } = await forkSession(parent, { dir: cwd, upToMessageId: first.boundary.turnId });
	assert(child && child !== parent);
	children.push(child);
	assert.equal(requests.length, count);
	const copy = await getSessionMessages(child, { dir: cwd });
	assert.deepEqual(
		copy.map((x) => x.message),
		original.map((x) => x.message),
	);
	let boundary = first.boundary,
		usage;
	const replay = manager.getSummary(taskId).agentSessionForkReplayLaunchArguments;
	const args = [
		...settings,
		"--resume",
		child,
		...(replay.appendSystemPromptText ? ["--append-system-prompt", replay.appendSystemPromptText] : []),
	];
	for (const text of ["SYNTHETIC_CHILD", "Repeat your last reply. No tools."]) {
		if (childTui) {
			ready = Promise.withResolvers();
			if (!terminalChild) {
				const action = {
					type: "command",
					command: "/usr/bin/curl -fsS --max-time 3 --data-binary @- " + env.ANTHROPIC_BASE_URL + "/child",
				};
				const childSettings = join(root, "child.json");
				writeFileSync(childSettings, JSON.stringify({ hooks: { Stop: [{ hooks: [action] }] } }));
				terminalChild = pty.spawn(binary, [...args, "--settings", childSettings, text], {
					env,
					cwd,
					cols: 124,
					rows: 38,
				});
				childExit = new Promise((resolve) => terminalChild.onExit(resolve));
				terminalChild.onData(() => {});
			} else {
				await delay(550);
				terminalChild.write(text);
				await delay(180);
				terminalChild.write("\r");
			}
			await waitFor(
				Promise.race([
					ready.promise,
					childExit.then(() => {
						throw Error("子 TUI 已退出");
					}),
				]),
				22000,
				"子 TUI Stop 缺失",
			);
			await delay(180);
		} else {
			const p = promisify(execFile)(binary, [...args, "--output-format", "json", "-p", text], {
				env,
				cwd,
				timeout: 25000,
			});
			p.child.stdin.end();
			const result = JSON.parse((await p).stdout);
			assert.equal(result.session_id, child);
		}
		const turn = readClaudeBoundary(child, await getSessionMessages(child, { dir: cwd }), boundary);
		assert.equal(turn.requests.length, usage ? 1 : 2);
		usage ??= turn.requests[0];
		boundary = turn.boundary;
	}
	const branch = requests.filter((r) => r.main && r.branch);
	assert(
		branch.length === 3 && branch[0].call && !branch[0].childResult && branch[1].childResult && branch[2].childResult,
	);
	assert(branch.every((r) => r.parentResult));
	assert.equal(events.length, ingests);
	assert.deepEqual(await observeClaudeTaskParent(manager, taskId), first);
	const cutoff = main[1].history;
	const prefix = branch[0].history.slice(0, cutoff.length);
	const semantic = (items) =>
		hash(JSON.stringify(items, (key, value) => (key === "cache_control" ? undefined : value)));
	const equalHistory = hash(cutoff) === hash(prefix),
		equalWithoutCacheMarks = semantic(cutoff) === semantic(prefix);
	assert.equal(cutoff.length, 3);
	assert.equal(branch[0].history.length, 5);
	assert.equal(branch[0].history[3].role, "assistant");
	if (childTui) {
		await delay(550);
		terminalChild.write("STOP_SYNTHETIC_CHILD");
		await delay(180);
		terminalChild.write("\r");
		await waitFor(inFlight.promise, 12000, "未观察到取消目标");
		await closeChild();
		await waitFor(disconnected.promise, 5000, "取消后子请求未断开");
		assert.equal(events.length, ingests);
		assert.deepEqual(await observeClaudeTaskParent(manager, taskId), first);
		assert.equal(requests.filter((r) => r.held).length, 1);
		cancelled = true;
	}
	const changes = main[1].blocks
		.map((old, index) => {
			const current = branch[0].blocks[index] ?? "";
			if (current === old) return null;
			const lines = old.split("\n"),
				other = current.split("\n");
			const diff = lines.findIndex((x, i) => x !== other[i]);
			return {
				index,
				line: diff,
				bytes: [Buffer.byteLength(old), Buffer.byteLength(current)],
				billing: old.startsWith("x-anthropic-billing-header"),
				identity: old.includes(parent) || current.includes(child),
				interactive: [old, current].map((x) => x.includes("interactive")),
				onlyIdentity: old.replaceAll(parent, "id") === current.replaceAll(child, "id"),
			};
		})
		.filter(Boolean);
	if (childTui) assert.equal(childCount, 2);
	console.log(
		JSON.stringify({
			bareCommand: true,
			parallel,
			childTui,
			childCount,
			changes,
			cancelled,
			equalHistory,
			equalWithoutCacheMarks,
			declaration: main[1].tools,
			version: first.version,
			model: first.boundary.model,
			route: "loopback",
			parent: hash(parent).slice(0, 16),
			child: hash(child).slice(0, 16),
			turn: hash(first.boundary.turnId).slice(0, 16),
			generation: first.generation,
			mode: first.requestedMode,
			reportedMode: first.lastReportedMode,
			hooks: events,
			extraIngests: events.length - ingests,
			captureRequests: 0,
			localRequests: requests.length,
			tools: [main[1].count, branch[0].count],
			sameTools: main[1].tools === branch[0].tools,
			sameSystem: main[1].system === branch[0].system,
			sameFirstMessage: main[1].first === branch[0].first,
			scratch: [main[1].scratch, branch[0].scratch],
			firstRequest: usage,
			cache: "unmeasured",
			read: true,
			continued: true,
			admission: first.admission,
		}),
	);
} catch (e) {
	console.error(
		"diagnostic",
		JSON.stringify({ events, requests: requests.map((x) => [x.main, x.branch, x.call, x.actual, x.count]) }),
	);
	console.error(
		e.name,
		e.code ?? "incomplete",
		e.stack
			?.split("\n")
			.slice(1)
			.filter((line) => line.includes("hot-fork"))
			.slice(0, 2),
	);
	process.exitCode = 1;
} finally {
	await closeChild();
	for (const child of children)
		await deleteSession(child, { dir: cwd }).catch(() => {
			process.exitCode = 1;
		});
	if (started) {
		manager.stopTaskSession(taskId);
		await Promise.race([exited.promise, delay(4000, undefined, { ref: false })]);
	}
	server.closeAllConnections();
	server.close();
}
