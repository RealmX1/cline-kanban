// 隔离裸 CLI，检查有工具分身，绝不将本地 usage 当缓存证据。
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { forkSession, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const binary = realpathSync(
	process.env.KANBAN_CLAUDE_NATIVE_SESSION_TEST_BINARY ||
		execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim(),
);
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /^\d+\.\d+\.\d+ /u);
const pin = process.argv.includes("--fixed");
const inherit = process.argv.includes("--inherit-tools");
const label = pin ? "sdk/forkSession" : "resume/fork-session";
const root = realpathSync(mkdtempSync("/tmp/kanban-claude-"));
const marker = randomUUID(),
	fixtureValue = randomUUID(),
	parent = randomUUID();
const observations = [];
const server = createServer(async (req, res) => {
	let raw = "";
	for await (const chunk of req) raw += chunk;
	if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
		res.writeHead(404).end();
		return;
	}
	const { messages, tools } = JSON.parse(raw);
	const input = JSON.stringify(messages);
	const call = input.includes("CHILD_READ") && !input.includes(fixtureValue);
	const n = observations.length + 1;
	if (n > (pin ? 8 : 5)) {
		res.writeHead(400).end();
		return;
	}
	observations.push({
		seed: input.includes(marker),
		child: input.includes("CHILD_READ"),
		returned: input.includes(fixtureValue),
		tools: tools.map((t) => t.name),
		declaration: createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
	});
	const block = call
		? { type: "tool_use", id: "toolu_" + n, name: "Read", input: { file_path: root + "/fixture.txt" } }
		: { type: "text", text: "DONE" };
	const message = {
		type: "message",
		id: "msg_" + n,
		model: "claude-sonnet-4-6",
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
	writeFileSync(root + "/fixture.txt", fixtureValue);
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
				"claude-sonnet-4-6",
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
		assert.equal(observations.length, 1);
		for (const id of children) {
			assert.equal(await run("CHILD_READ", ["--resume", id]), id);
			assert.equal(await run("CONTINUE_CHILD", ["--resume", id]), id);
		}
	} else {
		const child = await run("CHILD_READ", ["--resume", parent, "--fork-session"]);
		assert.notEqual(child, parent);
		assert.equal(await run("CONTINUE_CHILD", ["--resume", child]), child);
		children.push(child);
	}
	assert.equal(await run("PARENT_AFTER", ["--resume", parent]), parent);
	assert.equal(observations.length, pin ? 8 : 5);
	const original = observations[0],
		after = observations.at(-1);
	assert(original.tools.includes("Read") && (inherit ? original.tools.length > 1 : original.tools.length === 1));
	assert(observations.every((x) => x.seed && x.declaration === original.declaration));
	for (let i = 0; i < children.length; i++) {
		const offset = 1 + i * 3;
		assert(
			observations[offset].child &&
				!observations[offset].returned &&
				observations[offset + 1].returned &&
				observations[offset + 2].returned,
		);
	}
	assert(!after.child && !after.returned);
	console.log(
		JSON.stringify({
			version,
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
