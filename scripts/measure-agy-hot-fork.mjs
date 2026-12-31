import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdirSync, copyFileSync, writeFileSync, appendFileSync, realpathSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { statSync } from "node:fs";
import { createSyntheticForkCacheMeasurementPrompt as synthetic } from "./measure-native-agent-fork-prompt-cache.mjs";
assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--subscription"));
const live = process.argv[2] === "--subscription";
const binary = realpathSync(
	process.env.KANBAN_AGY_NATIVE_SESSION_TEST_BINARY ||
		spawnSync("/usr/bin/which", ["agy"], { encoding: "utf8" }).stdout.trim(),
);
const model = "gemini-4-neon-xhigh";
const scratch = process.env.KANBAN_TASK_SCRATCH_DIR;
const env = { HOME: process.env.HOME, PATH: process.env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: "1", TERM: "dumb" };
const hash = (t) => createHash("sha256").update(t).digest("hex").slice(0, 16);
const root = realpathSync(mkdtempSync("/tmp/kanban-agy-"));
const cwd = join(root, "working"),
	dir = join(root, ".gemini/antigravity-cli");
const log = (data) => {
	const s = JSON.stringify(data);
	console.log(s);
	if (live) appendFileSync(join(scratch, "agy.jsonl"), s + "\n", { mode: 0o600 });
};
try {
	mkdirSync(cwd);
	mkdirSync(join(dir, "cache"), { recursive: true });
	copyFileSync(join(env.HOME, ".gemini/antigravity-cli/cache/onboarding.json"), join(dir, "cache/onboarding.json"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ trustedWorkspaces: [cwd], useG1Credits: false }));
	const args = [
		"--gemini_dir",
		join(root, ".gemini"),
		"--app_data_dir",
		"antigravity-cli",
		"--settings",
		'{"useG1Credits":false}',
	];
	const run = (params, input) => {
		const p = spawnSync(binary, params, {
			cwd,
			env,
			input,
			encoding: "utf8",
			maxBuffer: 16000000,
			timeout: 90000,
			killSignal: "SIGKILL",
		});
		if (p.status !== 0) throw Error("agy exit " + p.status + " " + (p.error?.code ?? ""));
		return p.stdout.trim();
	};
	const version = run(["--version"]);
	assert(version && /^\d+\.\d+\.\d+$/u.test(version));
	assert(run([...args, "models"]).includes(model));

	// 与 Kanban 的 ACP 参数相同，隔离数据目录，保留原生登录 HOME。
	async function fork(sessionId) {
		const child = spawn(
			binary,
			[
				"acp",
				"--stdio",
				"--disable-telemetry",
				"--gemini-dir",
				join(root, ".gemini"),
				"--app-data-dir",
				"antigravity-cli",
			],
			{ env, cwd, stdio: ["pipe", "pipe", "ignore"] },
		);
		const exited = once(child, "exit");
		const deadline = setTimeout(() => child.kill("SIGKILL"), 20000);
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const rpc = async (id, method, params) => {
			child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
			for (;;) {
				const next = await lines.next();
				if (next.done) throw Error("ACP disconnected");
				const msg = JSON.parse(next.value);
				if (msg.id !== id) continue;
				if (msg.error)
					throw Error(
						"ACP " +
							method +
							" " +
							msg.error.code +
							(/authentication/i.test(msg.error.message) ? " authentication required" : ""),
					);
				return msg.result;
			}
		};
		try {
			const init = await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
			assert(init.agentCapabilities?.sessionCapabilities?.fork);
			if (!sessionId) {
				const empty = await rpc(10, "session/new", { cwd, mcpServers: [] });
				sessionId = empty.sessionId;
				assert(/^[a-f0-9-]{36}$/.test(sessionId));
			}
			const { sessionId: childId } = await rpc(2, "session/fork", { sessionId, cwd, mcpServers: [] });
			assert(/^[a-f0-9-]{36}$/.test(childId) && childId !== sessionId);
			if (init.agentCapabilities.sessionCapabilities.close) await rpc(3, "session/close", { sessionId: childId });
			assert(statSync(join(dir, "conversations", childId + ".db")).isFile());
			return childId;
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await exited;
			clearTimeout(deadline);
		}
	}
	let count = 0;
	function turn(role, prompt, id) {
		assert(++count <= 13);
		const output = run(
			[
				...args,
				"--no-server",
				"--model",
				model,
				"--effort",
				"xhigh",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--print-timeout",
				"75s",
				...(id ? ["--conversation", id] : []),
			],
			JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
		);
		const rows = output.split("\n").map((s) => JSON.parse(s));
		const results = rows.filter((r) => r.event === "result"),
			inits = rows.filter((r) => r.event === "init");
		assert(results.length === 1 && inits.length === 1 && results[0].result.status === "SUCCESS");
		const cid = results[0].result.conversation_id;
		assert(cid && (!id || cid === id) && cid === inits[0].conversation_id);
		const actual = inits[0].init.model;
		const steps = new Map();
		for (const { step_update: s } of rows) if (s?.state === "DONE") steps.set(s.step_index, s);
		const main = [...steps.values()].filter((s) => s.step_type === "agent_response");
		assert(
			main.length === 1 &&
				main[0].conversation_id === cid &&
				![...steps.values()].some((s) => ["tool", "subagent", "compaction"].includes(s.step_type)),
		);
		const u = main[0].usage;
		assert([u.input_tokens, u.cache_read_tokens, u.output_tokens].every((x) => Number.isSafeInteger(x) && x >= 0));
		const input = u.input_tokens + u.cache_read_tokens;
		log({
			role,
			model: actual,
			thread: hash(cid),
			step: main[0].step_index,
			input,
			cached: u.cache_read_tokens,
			output: u.output_tokens,
		});
		assert(input > 0 && input <= 64000 && u.output_tokens <= 2000 && actual === model);
		assert.equal(typeof results[0].result.response, "string", "缺少可核对的最终回复");
		return { id: cid, input, read: u.cache_read_tokens, text: results[0].result.response ?? "" };
	}
	if (!live) {
		await fork();
		log({ version, model, sessionFork: true, isolated: true, modelRequests: 0 });
	}
	if (live) {
		assert(scratch, "missing task scratch");
		mkdirSync(join(scratch, "agy-acp-started"));
		log({ version, model, transport: "stream-json + ACP session/fork", credits: false, embedded: true });
		const empty = turn("empty", "Only reply OK. No tools.");
		for (let i = 0; i < 3; i++) {
			const key = randomUUID();
			const parent = turn("seed", synthetic("RECALL_KEY=" + key, 32000));
			const before = turn("before", "Reply OK only. No tools. " + randomUUID(), parent.id);
			const childNativeSessionId = await fork(parent.id);
			const child = turn(
				"first",
				"Repeat only the original RECALL_KEY value. No tools. " + randomUUID(),
				childNativeSessionId,
			);
			const after = turn("after", "Reply OK only. No tools. " + randomUUID(), parent.id);
			const upper = Math.max(empty.input, parent.read);
			log({
				recalled: child.text.trim() === key,
				independent: parent.id !== child.id,
				upper,
				credits: false,
				embedded: true,
			});
			assert(child.text.trim() === key);
			if (
				[before, after].some((x) => x.input <= upper || x.read - upper < 0.8 * (x.input - upper)) ||
				parent.input <= upper ||
				child.input < parent.input * 0.9 ||
				child.read - upper < 0.9 * Math.max(before.input - upper, Math.min(before.read, after.read) - upper)
			)
				break;
		}
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
