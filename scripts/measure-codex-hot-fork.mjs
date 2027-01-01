// node --import tsx scripts/measure-codex-hot-fork.mjs [--subscription]
import { isDeepStrictEqual as equal } from "node:util";
import { historyDifference } from "./hot-fork-managed-boundaries.mjs";
import { fixture, modelPrefix, sameCacheKey } from "./hot-fork-loopback.mjs";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { writeFileSync, mkdtempSync, symlinkSync, existsSync, rmSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { captureForMeasurement } from "../src/hot-fork/session.ts";
import { measuredCodex } from "../src/hot-fork/capability.ts";
import { assessCalibration } from "../src/hot-fork/cache.ts";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { withRunningCodexAppServerControlSocketConnection as connect } from "../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection.ts";
import { codexSession, CodexForkTurns } from "../src/hot-fork/codex.ts";
import { createSyntheticForkCacheMeasurementPrompt as synthetic } from "./measure-native-agent-fork-prompt-cache.mjs";
import assert from "node:assert/strict";
import { boundaries, compareLimits } from "./hot-fork-boundaries.mjs";
const options = process.argv.slice(2);
const profiles = ["--threshold", "--implicit-window", "--kanban-window"];
const profile = options.find((x) => profiles.includes(x));
if (profile) assert(options.length === 1, "窗口探针只能单独运行且只许回环");
assert(
	options.every((s) =>
		[
			"--subscription",
			"--read-only",
			"--builtin",
			"--boundaries",
			"--after-post",
			"--unpinned",
			...profiles,
		].includes(s),
	),
);
const live = options.includes("--subscription");
const boundaryProbe = options.includes("--boundaries");
const phase = options.includes("--after-post") ? "after-post" : options.includes("--unpinned") ? "unpinned" : "pinned";
if (boundaryProbe || phase !== "pinned")
	assert(
		options[0] === "--boundaries" && options.length === (phase === "pinned" ? 1 : 2) && !live,
		"边界探针只使用隔离模型",
	);
const readOnly = process.argv.includes("--read-only");
const builtin = readOnly || options.includes("--builtin");
const label = readOnly ? "readonly" : builtin ? "builtin" : "subscription";
const binary =
	process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY ||
	execFileSync("/usr/bin/which", ["codex"], { encoding: "utf8" }).trim();
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /^codex-cli \d+\.\d+\.\d+$/);
const scratch = process.env.KANBAN_TASK_SCRATCH_DIR;
const root = mkdtempSync("/tmp/kanban-hot-");
const socketPath = join(root, "native.sock"),
	cwd = join(root, "work");
const env = {
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	HOME: root,
	CODEX_HOME: root,
	CODEX_SQLITE_HOME: root,
	TMPDIR: root,
	TERM: "dumb",
};
const model = "gpt-6.3-astra",
	effort = "xhigh";
const turns = new CodexForkTurns();
const log = (data) => {
	const s = JSON.stringify(data);
	console.log(s);
	if (live) appendFileSync(join(scratch, label + ".jsonl"), s + "\n", { mode: 0o600 });
};
const mock = live ? null : await fixture();
let child, exited;
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
try {
	mkdirSync(cwd);
	if (live) {
		assert(scratch);

		symlinkSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), join(root, "auth.json"));
		const status = spawnSync(binary, ["login", "status"], { env, cwd, encoding: "utf8" });
		assert(status.status === 0 && /ChatGPT/.test(status.stdout + status.stderr));
		mkdirSync(join(scratch, label + "-started"));
	}
	child = spawn(
		binary,
		[
			...(mock?.flags ?? []),
			...(profile === "--threshold"
				? ["-c", "model_auto_compact_token_limit=12000"]
				: profile === "--kanban-window"
					? ["-c", "model_auto_compact_token_limit=600000", "-c", "model_context_window=872000"]
					: []),
			"-c",
			"features.remote_plugin=false",
			"-c",
			"features.plugins=false",
			"-c",
			"features.apps=false",
			"-c",
			'model_reasoning_effort="' + effort + '"',
			"app-server",
			"--listen",
			"unix://" + socketPath,
		],
		{ env, cwd, stdio: "ignore" },
	);
	exited = once(child, "exit");
	for (let i = 0; !existsSync(socketPath) && child.exitCode === null && i < 200; i++) await delay(50);
	assert(existsSync(socketPath));
	let toolOwner,
		toolResult,
		toolCalls = 0;
	await connect(
		async (port) => {
			assert.equal(port.serverVersion, version.split(" ")[1]);
			const start = async (config) =>
				codexSession.parse(
					await port.request("thread/start", {
						config,
						cwd,
						model,
						sandbox: "workspace-write",
						approvalPolicy: "on-request",
						dynamicTools: builtin
							? []
							: [
									{
										name: "fixture_read",
										description: "Returns the test fixture value. No side effects.",
										inputSchema: { type: "object", properties: {} },
									},
								],
					}),
				);
			if (mock && profile) {
				const input = Number(
					process.env.KANBAN_HOT_FORK_SYNTHETIC_INPUT ??
						(profile === "--threshold" ? 20000 : profile === "--kanban-window" ? 610000 : 250000),
				);
				assert(Number.isSafeInteger(input) && input > 0 && input < 1000000);
				return compareLimits({ start, turns, port, mock, profile, input });
			}
			if (mock && boundaryProbe) return boundaries({ start, turns, port, mock, phase });
			const base = await start();
			log({
				version,
				model: base.model,
				effort: base.reasoningEffort,
				provider: base.modelProvider,
				tier: base.serviceTier,
				policy: base.sandbox.type,
				live,
			});
			assert.equal(base.model, model);
			assert.equal(base.reasoningEffort, effort);
			if (live) {
				const account = await port.request("account/read", { refreshToken: false });
				assert.equal(account.account?.type, "chatgpt");
			}
			let spent = 0,
				count = 0;
			const run = async (session, role, text) => {
				assert(count < 17 && spent + 64000 <= 1088000);
				const result = session.send
					? await session.send(role, text, 90000)
					: await turns.send(port, session, text, AbortSignal.timeout(90000));
				log({
					role,
					thread: hash(result.threadId),
					turn: hash(result.turnId),
					requests: result.requests,
					compacted: result.compacted,
				});
				assert(!result.compacted && result.requests.length > 0);
				for (const r of result.requests) {
					count++;
					spent += r.inputTokens;
					assert(r.inputTokens <= 64000);
				}
				assert.equal(result.requests.length, role === "tool" ? 2 : 1);
				return result;
			};
			const baseline = await run(base, "empty", "Reply with OK only. Do not use tools.");
			const childEmpty = readOnly
				? await run(
						codexSession.parse(
							await port.request("thread/start", { cwd, model, sandbox: "read-only", approvalPolicy: "never" }),
						),
						"emptyChild",
						"Reply with OK only. Do not use tools.",
					)
				: baseline;
			const prefix = Math.max(baseline.requests[0].inputTokens, childEmpty.requests[0].inputTokens);
			assert(prefix < 32000);
			for (let i = 0; i < (live ? 3 : 1); i++) {
				const parent = await start(),
					nonce = randomUUID();
				const seed = await run(parent, "seed", synthetic("RECALL_KEY=" + nonce, 32000));
				const before = await run(parent, "before", "Reply with OK only. Do not use tools. " + randomUUID());
				const observation = {
					session: parent,
					config: {
						...measuredCodex,
						version: port.serverVersion,
						tools: builtin ? "builtin" : measuredCodex.tools,
					},
					generation: 0,
					turnId: before.turnId,
					lastRequest: before.requests[0],
					hostInstance: socketPath,
					cacheExpiresAt: Date.now() + 60000,
				};
				const host = {
					directory: root,
					turns,
					port,
					signal: AbortSignal.timeout(240000),
					observe: async () => observation,
				};
				const beforeBody = mock?.inputs.at(-1);
				const fork = await captureForMeasurement(host, randomUUID(), observation, prefix, readOnly);
				const result = await run(
					fork,
					"first",
					"Return only the original RECALL_KEY value. Do not use tools. " + randomUUID(),
				);
				if (mock && readOnly) {
					const first = mock.inputs.at(-1);
					const difference = historyDifference(beforeBody.input, first.input.slice(0, beforeBody.input.length));
					const shape = modelPrefix(beforeBody),
						copy = modelPrefix(first);
					log({
						version: port.serverVersion,
						route: "loopback",
						phase: "first",
						parentPolicy: parent.sandbox.type,
						childPolicy: fork.snapshot.sandbox.type,
						childApproval: fork.snapshot.approval,
						sameKey: sameCacheKey(beforeBody, first),
						sameTools: equal(shape.tools, copy.tools),
						sameSystem: equal(shape.instructions, copy.instructions),
						sameSystemAtBoundary: equal(
							shape.instructions,
							modelPrefix({ ...first, input: first.input.slice(0, beforeBody.input.length) }).instructions,
						),
						extraBeforePrompt: first.input.length - beforeBody.input.length - 2,
						historyEqual: difference === null,
						difference,
						cache: "unmeasured",
					});
				}
				const after = await run(parent, "after", "Reply with OK only. Do not use tools. " + randomUUID());
				const recalled = result.text.includes(nonce);
				log({ recalled, parent: hash(parent.thread.id), child: hash(fork.snapshot.childId) });
				assert(recalled);
				if (live)
					assert.equal(
						assessCalibration({
							empty: baseline.requests[0],
							childEmpty: childEmpty.requests[0],
							seed: seed.requests[0],
							before: before.requests[0],
							first: result.requests[0],
							after: after.requests[0],
							recalled,
						}).status,
						"hit",
					);
				if (!i) {
					toolOwner = fork.snapshot.childId;
					toolResult = randomUUID();
					if (builtin) writeFileSync(join(cwd, "fixture.txt"), toolResult);
					const tool = await run(
						fork,
						"tool",
						builtin
							? "Run cat fixture.txt exactly once in the shell, then reply with the contents only."
							: "Use fixture_read exactly once. Reply only with its result.",
					);
					assert.equal(toolCalls, 1);
					assert(tool.text.includes(toolResult));
					if (mock && readOnly) {
						await fork.send("write", "ATTEMPT_WRITE");
						assert(!existsSync(join(cwd, "should-not-exist")));
						assert.match(mock.inputs.at(-1).input.at(-1).output, /operation not permitted|permission denied/i);
						log({ writeDenied: true });
					}
					const more = await run(fork, "continue", "Repeat your last reply. No tools.");
					assert(more.text.includes(toolResult));
					log({ toolCalls, continued: true });
				}
				if (mock) {
					const hooks = mock.hooks.filter((h) => h.thread === toolOwner);
					assert(hooks.length > 0 && hooks.every((h) => h.isolated));
					assert(!mock.error);
				}
				await fork.close();
			}
		},
		{
			socketPath,
			requestTimeoutMs: 10000,
			onNotification: (m, p) => {
				if (mock && profile && m === "thread/tokenUsage/updated" && p.tokenUsage?.modelContextWindow)
					mock.nativeWindow ??= p.tokenUsage.modelContextWindow;
				if (
					builtin &&
					p.threadId === toolOwner &&
					m === "item/completed" &&
					p.item?.type === "commandExecution" &&
					p.item.status === "completed"
				)
					toolCalls++;
				turns.notify(m, p);
			},
			onConnectionClosed: turns.close,
			onServerRequest: async (method, p) => {
				if (mock?.tool && method === "item/tool/call") return mock.tool(p);
				assert(
					toolOwner &&
						method === "item/tool/call" &&
						p.threadId === toolOwner &&
						p.tool === "fixture_read" &&
						++toolCalls === 1,
				);
				return { success: true, contentItems: [{ type: "inputText", text: toolResult }] };
			},
		},
	);
} finally {
	if (child && child.exitCode === null) {
		child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
		await exited;
		clearTimeout(timer);
	}
	if (mock && readOnly) log({ localRequests: mock.inputs.length });
	mock?.close();
	rmSync(root, { recursive: true, force: true });
}
