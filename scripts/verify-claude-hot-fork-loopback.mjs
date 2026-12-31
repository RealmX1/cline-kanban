// 隔离裸 CLI，检查有工具分身，绝不将本地 usage 当缓存证据。
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { forkSession, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const binary = realpathSync(
	process.env.KANBAN_CLAUDE_NATIVE_SESSION_TEST_BINARY ||
		execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim(),
);
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /^\d+\.\d+\.\d+ /u);
const pin = process.argv.includes("--fixed");
const inherit = process.argv.includes("--inherit-tools");
const parentTool = process.argv.includes("--parent-tool");
const seedCount = parentTool ? 2 : 1;
const expectedRequests = seedCount + (pin ? 6 : 3) + 1;
const label = pin ? "sdk/forkSession" : "resume/fork-session";
const model = "claude-sonnet-4-6";
const sdk = pin
	? JSON.parse(readFileSync(new URL("package.json", import.meta.resolve("@anthropic-ai/claude-agent-sdk")), "utf8"))
			.version
	: undefined;
const hash = (text) => createHash("sha256").update(text).digest("hex");
const root = realpathSync(mkdtempSync("/tmp/kanban-claude-"));
const marker = randomUUID(),
	slots = Array.from({ length: pin ? 2 : 1 }, (_, i) => ({
		prompt: "CHILD_READ_" + randomUUID(),
		value: randomUUID(),
		file: root + "/fixture-" + i + ".txt",
	})),
	parent = randomUUID();
const parentSlot = { file: root + "/parent.txt", value: randomUUID() };
const observations = [];
const textOnly = ({ content }) => (typeof content === "string" ? content : content.map((part) => part.text).join(""));
const server = createServer(async (req, res) => {
	let raw = "";
	for await (const chunk of req) raw += chunk;
	if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
		res.writeHead(404).end();
		return;
	}
	const { messages, tools, model: actualModel, system } = JSON.parse(raw);
	const input = JSON.stringify(messages);
	const selected = slots.filter((x) => input.includes(x.prompt));
	const values = slots.filter((x) => input.includes(x.value));
	const slot = selected[0] ?? (parentTool ? parentSlot : undefined);
	const call = slot && !input.includes(slot.value);
	const results = messages
		.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
		.filter((x) => x.type === "tool_result");
	const n = observations.length + 1;
	const id = "toolu_" + n;
	if (n > expectedRequests) {
		res.writeHead(400).end();
		return;
	}
	observations.push({
		seed: input.includes(marker),
		model: actualModel,
		system: hash(JSON.stringify(system ?? null)),
		parentInput: hash(JSON.stringify(messages[0])),
		seedText: hash(textOnly(messages[0])),
		seedFormat:
			typeof messages[0].content === "string" ? "string" : messages[0].content.map((x) => Object.keys(x).sort()),
		seedIndex: messages.findIndex((x) => JSON.stringify(x).includes(marker)),
		parentContent: hash(JSON.stringify(messages[0], (key, value) => (key === "cache_control" ? undefined : value))),
		cachedMark: JSON.stringify(messages[0]).includes('"cache_control":'),
		prefixMessages: messages.length - 1,
		seedResponse: hash(JSON.stringify(messages.slice(0, -1))),
		parentResult: input.includes(parentSlot.value),
		failedRead: results.some((result) => result.is_error),
		prompts: selected.map((x) => slots.indexOf(x)),
		values: values.map((x) => slots.indexOf(x)),
		call: call ? id : null,
		results: results.map((x) => x.tool_use_id),
		tools: tools.map((t) => t.name),
		declaration: hash(JSON.stringify(tools)),
	});
	const block = call
		? { type: "tool_use", id, name: "Read", input: { file_path: slot.file } }
		: { type: "text", text: "DONE" };
	const message = {
		type: "message",
		id: "msg_" + n,
		model,
		role: "assistant",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 60, output_tokens: 5 },
	};
	res.writeHead(200, { "content-type": "text/event-stream" });
	const emit = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
	emit("message_start", { message });
	emit("content_block_start", {
		index: 0,
		content_block: call ? { ...block, input: {} } : { type: "text", text: "" },
	});
	emit("content_block_delta", {
		index: 0,
		delta: call
			? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
			: { type: "text_delta", text: block.text },
	});
	emit("content_block_stop", { index: 0 });
	emit("message_delta", {
		delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
		usage: { output_tokens: 5 },
	});
	emit("message_stop", {});
	res.end();
});
try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	for (const slot of slots) writeFileSync(slot.file, slot.value);
	const run = async (text, args) => {
		const env = {
			HOME: root,
			CLAUDE_CONFIG_DIR: root + "/.claude",
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
			SHELL: "/bin/sh",
			TMPDIR: root,
			TERM: "dumb",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port,
			ANTHROPIC_API_KEY: "loopback-only",
		};
		const p = promisify(execFile)(
			binary,
			[
				"--bare",
				"--output-format",
				"json",
				"--strict-mcp-config",
				"--model",
				model,
				...(inherit ? [] : ["--tools", "Read", "--allowedTools", "Read"]),
				...args,
				"-p",
				text,
			],
			{ cwd: root, env, timeout: 25000 },
		);
		p.child.stdin.end();
		const result = JSON.parse((await p).stdout);
		assert(!result.is_error && result.session_id);
		return result.session_id;
	};
	if (parentTool) writeFileSync(parentSlot.file, parentSlot.value);
	assert.equal(await run(marker, ["--session-id", parent]), parent);
	const children = [];
	if (pin) {
		process.env.HOME = root;
		process.env.CLAUDE_CONFIG_DIR = root + "/.claude";
		const messages = await getSessionMessages(parent, { dir: root });
		const last = messages.at(-1);
		assert(last?.uuid && last.type === "assistant");
		for (let i = 0; i < 2; i++) {
			const child = await forkSession(parent, { dir: root, upToMessageId: last.uuid });
			assert(child.sessionId && child.sessionId !== parent && !children.includes(child.sessionId));
			const copy = await getSessionMessages(child.sessionId, { dir: root });
			assert.deepEqual(
				copy.map((x) => x.message),
				messages.map((x) => x.message),
			);
			children.push(child.sessionId);
		}
		assert.equal(observations.length, seedCount);
		for (const [i, id] of children.entries()) {
			assert.equal(await run(slots[i].prompt, ["--resume", id]), id);
			assert.equal(await run("CONTINUE_CHILD", ["--resume", id]), id);
		}
	} else {
		const child = await run(slots[0].prompt, ["--resume", parent, "--fork-session"]);
		assert.notEqual(child, parent);
		assert.equal(await run("CONTINUE_CHILD", ["--resume", child]), child);
		children.push(child);
	}
	assert.equal(await run("PARENT_AFTER", ["--resume", parent]), parent);
	assert.equal(observations.length, expectedRequests);
	const original = observations[0],
		after = observations.at(-1);
	assert(original.tools.includes("Read") && (inherit ? original.tools.length > 1 : original.tools.length === 1));
	assert(observations.every((x) => x.model === model && x.seed && x.declaration === original.declaration));
	const inherited = parentTool ? [original.call] : [];
	if (parentTool) {
		assert(original.call && !observations[1].call);
		assert(!original.parentResult);
		assert(observations.slice(1).every((x) => x.parentResult && !x.failedRead));
	}
	assert.equal(after.prefixMessages, parentTool ? 4 : 2);
	assert(observations.every((x) => x.system === original.system && x.seedText === original.seedText));
	for (const [i] of children.entries()) {
		const start = seedCount + i * 3;
		const [child, tool, continuation] = observations.slice(start, start + 3);
		assert(child.call && !tool.call && !continuation.call);
		for (const current of [child, tool, continuation]) assert.deepEqual(current.prompts, [i]);
		assert.deepEqual(child.values, []);
		assert.deepEqual(child.results, inherited);
		assert.equal(child.prefixMessages, after.prefixMessages);
		assert.equal(child.seedResponse, after.seedResponse);
		for (const current of [tool, continuation]) {
			assert.deepEqual(current.values, [i]);
			assert(!current.failedRead);
			assert.deepEqual(current.results, [...inherited, child.call]);
		}
	}
	assert(!after.prompts.length && !after.values.length);
	assert.deepEqual(after.results, inherited);
	console.log(
		JSON.stringify({
			version,
			sdk,
			model: original.model,
			parent: hash(parent).slice(0, 16),
			childIds: children.map((x) => hash(x).slice(0, 16)),
			parentTool,
			prefixMessages: after.prefixMessages,
			distinctToolResults: true,
			linkedToolIds: true,
			literalSeed: observations.every((x) => x.parentInput === original.parentInput),
			sameSystem: observations.every((x) => x.system === original.system),
			sameChildPrefix: children.every(
				(_, i) => observations[seedCount + 3 * i].seedResponse === observations[seedCount].seedResponse,
			),
			sameParentContent: observations.every((x) => x.parentContent === original.parentContent),
			firstParentCacheMark: original.cachedMark,
			firstChildCacheMark: observations[seedCount].cachedMark,
			sameSeedText: observations.every((x) => x.seedText === original.seedText),
			sameAsParentResume: observations[seedCount].seedResponse === after.seedResponse,
			seedFormat: [original, observations[seedCount], after].map((x) => x.seedFormat),
			seedPosition: [original, observations[seedCount], after].map((x) => x.seedIndex),
			mode: label,
			profile: inherit ? "bare-default" : "Read",
			toolCount: original.tools.length,
			declaration: original.declaration,
			children: children.length,
			independent: true,
			retained: true,
			read: true,
			continued: true,
			parentIsolated: true,
			loopback: true,
			modelRequests: observations.length,
			captureRequests: pin ? 0 : null,
		}),
	);
} finally {
	server.close();
	rmSync(root, { recursive: true, force: true });
}
