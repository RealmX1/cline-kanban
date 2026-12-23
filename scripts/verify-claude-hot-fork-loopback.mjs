// 隔离裸 CLI，检查有工具分身，绝不将本地 usage 当缓存证据。
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const binary = execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim();
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /^2\.1\.331 /);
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
	if (n > 5) {
		res.writeHead(400).end();
		return;
	}
	observations.push({
		seed: input.includes(marker),
		child: input.includes("CHILD_READ"),
		returned: input.includes(fixtureValue),
		tools: tools.map((t) => t.name),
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
				"--tools",
				"Read",
				"--allowedTools",
				"Read",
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
	const child = await run("CHILD_READ", ["--resume", parent, "--fork-session"]);
	assert.notEqual(child, parent);
	assert.equal(await run("CONTINUE_CHILD", ["--resume", child]), child);
	assert.equal(await run("PARENT_AFTER", ["--resume", parent]), parent);
	console.log(JSON.stringify({ version, observations }));
	assert.equal(observations.length, 5);
	assert(observations.every((x) => x.seed && x.tools.includes("Read")));
	assert(
		observations[1].child &&
			observations[2].returned &&
			observations[3].returned &&
			!observations[4].child &&
			!observations[4].returned,
	);
} finally {
	server.close();
	rmSync(root, { recursive: true, force: true });
}
