import { verifyDisconnect } from "./verify-hot-fork-disconnect.mjs";
// 默认隔离回环。显式 --subscription 使用本机原生 ChatGPT 登录，绝不读取真实会话。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import { prepareCodexNativeSessionControlHostLaunch as prepare } from "../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch.ts";
import { withRunningCodexAppServerControlSocketConnection as connect } from "../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection.ts";
import { configureCodexHooks } from "../src/terminal/codex-hook-config.ts";
import { projectLegacyState } from "../src/core/session-activity.ts";
import { resolveAgentGuidanceDocumentPath } from "../src/core/agent-guidance-document-reference.ts";
import { renderTaskSessionWorktreeGuardPrompt } from "../src/prompts/append-system-prompt.ts";
import { formatCodexDeveloperInstructionsLaunchArgument } from "../src/core/agent-system-prompt-contract.ts";
import {
	CodexForkTurns,
	createCodexTaskForkBinding,
	withCodexTaskHotFork,
	readHotForkResult,
} from "../src/hot-fork/index.ts";
import { assessCalibration } from "../src/hot-fork/cache.ts";
import { readBoundSource, verifyCompletedTurn } from "../src/hot-fork/task-host.ts";
import { readNativeToolProfile } from "../src/hot-fork/tool-profile.ts";
import { captureForMeasurement } from "../src/hot-fork/session.ts";
import { fixture } from "./hot-fork-loopback.mjs";
import { createSyntheticForkCacheMeasurementPrompt as synthetic } from "./measure-native-agent-fork-prompt-cache.mjs";

const flags = process.argv.slice(2);
assert(
	flags.every((v) =>
		[
			"--subscription",
			"--task",
			"--verified-call",
			"--native-tools",
			"--reuse-baseline",
			"--disconnect",
		].includes(v),
	),
);
const live = flags.includes("--subscription"),
	task = flags.includes("--task"),
	verified = flags.includes("--verified-call");
const defaults = flags.includes("--native-tools");
assert(!defaults || task);
const reuse = flags.includes("--reuse-baseline");
assert(!reuse || (defaults && live));
assert(!verified || !live || reuse,"实测调用必须指定同一配置的空历史记录");
const label = reuse
		? "native-ready"
		: defaults
			? "native-tools"
			: verified
				? "verified"
				: task
					? "task-profile"
					: "managed";
const disconnect = flags.includes("--disconnect");
assert(!disconnect || !live);
const scratch = process.env.KANBAN_TASK_SCRATCH_DIR;
const loginHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const binary = realpathSync(process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY || execFileSync("/usr/bin/which", ["codex"], { encoding: "utf8" }).trim());
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
assert.match(version, /^codex-cli \d+\.\d+\.\d+$/);

const model = "gpt-6.3-astra";
const log = (record) => {
	const line = JSON.stringify(record);
	console.log(line);
	if (live) appendFileSync(join(scratch, label + ".jsonl"), line + "\n", { mode: 0o600 });
};
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const otherBinary = live ? undefined : process.env.KANBAN_HOT_FORK_ALTERNATE_PATH_BINARY;
const guard = live ? undefined : process.env.HOT_FORK_ISOLATED_TEST_RECORDS;
const taskId = guard ? "t0001" : "synthetic-hot-parent";
const workspaceId = guard ? "ws" : "isolated-hot-fork";
const root = realpathSync(mkdtempSync("/tmp/kht-"));
const cwd = join(root, "work"),
	codexHome = join(root, "codex"),
	directory = join(root, "results");
const events = [];
const receiver = createServer(async (req, res) => {
	if (!req.url.startsWith("/api/trpc/hooks.ingest")) {
		res.writeHead(404).end();
		return;
	}
	let body = "";
	for await (const b of req) body += b;
	const hook = JSON.parse(body)["0"];
	events.push({
		event: hook.event,
		identity: hook.agentNativeConversationSessionIdentity,
		task: hook.taskId,
		incarnation: hook.hookRuntimeSessionIncarnationId,
		capturedAt: hook.hookEventCapturedAtEpochMs,
	});
	res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([{ result: { data: { ok: true } } }]));
});
const loopback = live ? null : await fixture();
const env = {
	HOME: root,
	CODEX_HOME: codexHome,
	CODEX_SQLITE_HOME: codexHome,
	TERM: "xterm-256color",
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	LANG: "en_US.UTF-8",
	TMPDIR: root,
	KANBAN_TASK_ID: taskId,
	KANBAN_HOOK_TASK_ID: taskId,
	KANBAN_HOOK_WORKSPACE_ID: workspaceId,
	KANBAN_RUNTIME_HOST: "127.0.0.1",
	KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(root, "ledger"),
};
if (guard) {
	assert(guard.includes("user-intent-gate-hook-"));
	env.KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT = guard;
	env.KANBAN_RVF_REVIEWER_SESSION = "1";
	const ws = join(root, ".cline", "kanban", "workspaces", workspaceId);
	mkdirSync(ws, { recursive: true });
	writeFileSync(
		join(ws, "board.json"),
		JSON.stringify({ columns: [{ id: "in_progress", cards: [{ id: taskId, createdAt: 1700000000000 }] }] }),
	);
}
const args = [
	"--no-alt-screen",
	"-C",
	cwd,
	"--model",
	model,
	"--dangerously-bypass-approvals-and-sandbox",
	"-c",
	'model_reasoning_effort="xhigh"',
	...(defaults
		? []
		: ["-c", "features.plugins=false", "-c", "features.remote_plugin=false", "-c", "features.apps=false"]),
	...(loopback?.flags.slice(0, 4) ?? []),
];
// 将正式 hook 入口写到本次实验的启动参数，不能让 hook 再次执行实验入口。
const guidance = renderTaskSessionWorktreeGuardPrompt(
	taskId,
	cwd,
	'"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH"',
	join(root, "docs", "kanban-command-reference.md"),
).replaceAll(
	resolveAgentGuidanceDocumentPath("task-authoring-and-startup-settings.md"),
	join(root, "docs", "task-authoring-and-startup-settings.md"),
);
const relation =
	"# Kanban Relations Of This Task\n## Provenance\nSynthetic task in an isolated workspace created by a synthetic test parent.";
const append = guidance.trim() + "\n\n" + relation;
const snapshot = task
	? {
			harness: "codex",
			usesCustomGuidance: false,
			kanbanGuidance: guidance,
			extraAppend: null,
			replayNativeBase: null,
			replayCodexExplicitAppend: null,
			base: { status: "unrecorded", source: null, text: null },
			append: { source: "-c developer_instructions", status: "handed_to_harness", text: append },
			generatedGuidance: [{ title: "关系邻域", text: relation }],
		}
	: null;
if (task) {
	assert(!append.includes(homedir()) && !append.includes(process.cwd()));
	args.push("-c", formatCodexDeveloperInstructionsLaunchArgument(append));
}
const originalEntry = process.argv[1],
	execArgs = process.execArgv;
try {
	process.argv[1] = fileURLToPath(new URL("../src/kanban-agent-hook-cli.ts", import.meta.url));
	process.execArgv = ["--import", createRequire(import.meta.url).resolve("tsx")];
	configureCodexHooks(args);
} finally {
	process.argv[1] = originalEntry;
	process.execArgv = execArgs;
}

// 接续受管实验时，空历史和上次未完成的种子已消耗两次请求。新一轮最多 17 次。
const requestLimit = reuse ? (verified ? 7 : 17) : defaults ? 20 : 17;
let inventory;
let count = 0, spent = 0;
function reserveRequests(n) {
	if (!live) return;
	assert(count + n <= requestLimit && spent + n * 64000 <= requestLimit * 64000, "没有足够的校准预算");
}
function record(role, threadId, turnId, requests) {
	for (const r of requests) {
		count++;
		spent += r.inputTokens;
		assert(
			count <= requestLimit && (!live || r.outputTokens <= 2000) &&
				r.inputTokens <= 64000 &&
				spent <= (defaults ? 1280000 : 1088000),
		);
	}
	log({ role, thread: hash(threadId), turn: hash(turnId), requests });
}

async function trial(baseline, index) {
	const parentTool=defaults && (!reuse || index===1);
	reserveRequests(!baseline ? 1 : (parentTool ? 6 : 5) + (index === 1 ? 1 : 0));
	const key = randomUUID(),
		markerValue = randomUUID(),
		incarnation = randomUUID();
	const initial = baseline
		? synthetic(
				"RECALL_KEY=" + key,
				defaults ? Math.min([21000, 27500, 33000, 24000][index - 1], 60000 - baseline.inputTokens) : 28000,
			)
		: "Reply OK only. No tools.";
	const parentToken = randomUUID();
	const parentEffect = join(cwd, "seen-" + index);
	if (parentTool)
		writeFileSync(
			join(cwd, "parent-marker.sh"),
			'set -eu\ntest "$KANBAN_TASK_ID" = "' +
				taskId +
				'"\necho "$CODEX_THREAD_ID" >> seen-' +
				index +
				"\necho " +
				parentToken +
				"\n",
		);
	const startedAt = Date.now();
	events.length = 0;
	const environment = { ...env, KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID: incarnation };
	const launch = await prepare({
		binary,
		arguments: [...args, initial],
		workingDirectoryPath: cwd,
		environment,
		workspaceId,
		conversationSessionId: taskId,
		runtimeSessionIncarnationId: incarnation,
	});
	assert(launch);
	assert.equal(launch.endpoint.cliVersion, version.split(" ")[1]);
	let term,
		exit,
		closed = false,
		output = "";
	const wait = async (n) => {
		const deadline = Date.now() + 90000;
		while (!closed && Date.now() < deadline) {
			if (events.filter((x) => x.event === "to_review").length >= n) return;
			if (/requires authentication|Sign in with ChatGPT|session limit reached|unexpected status 429/i.test(output))
				throw Error("CLI login or subscription unavailable");
			await delay(120);
		}
		throw Error("TUI 未正常交棒");
	};
	try {
		term = pty.spawn(launch.binary, launch.args, { cwd, env: environment, cols: 124, rows: 38 });
		exit = new Promise((resolve) =>
			term.onExit(() => {
				closed = true;
				resolve();
			}),
		);
		term.onData((text) => {
			output = (output + text).slice(-4096);
			if (text.includes("\x1b[6n")) term.write("\x1b[1;1R");
			if (text.includes("\x1b[c")) term.write("\x1b[?1;2c");
		});
		await wait(1);
		const identity = events.find((x) => x.identity)?.identity;
		assert(identity?.nativeSessionId && identity.transcriptPath);
		const threadId = identity.nativeSessionId;
		const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" };
		const binding = createCodexTaskForkBinding({
			workspaceId,
			conversationSessionId: taskId,
			directory,
			signal: AbortSignal.timeout(240000),
			readSummary: async () => ({
				agentId: "codex",
				taskId,
				workspacePath: cwd,
				sessionSystemPromptSnapshot: snapshot,
				...facets,
				state: projectLegacyState(facets),
				startedAt,
				codexNativeSessionControlEndpoint: launch.endpoint,
				runtimeSessionIncarnationId: incarnation,
				agentNativeConversationSessionIdentity: identity,
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: events.filter((x) => x.event === "to_in_progress").at(-1).capturedAt,
					evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
				},
			}),
			handleChildRequest: async () => {
				throw Error("实验不自动回答交互请求");
			},
		});
		const parent = async (role, n) => {
			if (n > 1) {
				reserveRequests(parentTool && role === "before" ? 2 : 1);
				await delay(450);
				term.write(
					parentTool && role === "before"
						? "PARENT_SHELL_CHECK Use exec_command once: sh ./parent-marker.sh. Reply only with the command output. Do not invoke any other tools."
						: "Reply with OK only. Do not use tools. " + randomUUID(),
				);
				await delay(160);
				term.write("\r");
				await wait(n);
			}
			// Stop 进入 HTTP 接收端时尚未退回原生回合。仅等待本轮收尾，不补发请求。
			await connect(
				async (port) => {
					assert.equal(port.serverVersion, launch.endpoint.cliVersion);
					const deadline = Date.now() + 10000;
					do {
						const { thread } = await port.request("thread/read", { threadId, includeTurns: false });
						if (thread.status.type === "idle") return;
						await delay(100);
					} while (!closed && Date.now() < deadline);
					throw Error("父回合未收尾");
				},
				{ socketPath: launch.endpoint.socketPath, requestTimeoutMs: 30000 },
			);
			const records = readFileSync(identity.transcriptPath, "utf8").trim().split("\n").map(JSON.parse);
			const applied = records.filter((r) => r.payload?.type === "thread_settings_applied").at(-1)
				?.payload.thread_settings;
			const meter = records.filter((r) => r.type === "token_usage_record").at(-1)?.payload;
			const last = records.filter((r) => r.payload?.type === "token_count").at(-1)?.payload.info?.last_token_usage;
			log({
				observed: role,
				thread: hash(threadId),
				turn: meter?.turn_id && hash(meter.turn_id),
				policy: applied?.approval_policy,
				tier: applied?.service_tier ?? null,
				effort: applied?.reasoning_effort,
				provider: applied?.model_provider_id,
				model: applied?.model,
				context: applied?.collaboration_mode?.mode,
				hasRequest: !!meter?.response_id,
				input: meter?.usage?.input_tokens,
				read: meter?.usage?.cached_input_tokens,
				output: meter?.usage?.output_tokens,
				matched:
					last?.input_tokens === meter?.usage?.input_tokens &&
					last?.cached_input_tokens === meter?.usage?.cached_input_tokens,
				complete: records.at(-1)?.payload?.type === "task_complete",
			});
			const { source } = await readBoundSource(binding);
			assert.equal(source.config.version, launch.endpoint.cliVersion);
			assert.equal(source.session.thread.id, threadId);
			assert(
				events.every(
					(e) => e.task === taskId && e.identity?.nativeSessionId === threadId && e.incarnation === incarnation,
				),
			);
			// 校准仅接受一个原生响应的父轮，额外请求一律停测。
			const usage = records.filter((x) => x.type === "token_usage_record" && x.payload.turn_id === source.turnId);
			if (defaults) {
				log({ inventory: source.config.tools, window: source.contextWindow, protocol: source.config.protocol, version:source.config.version });
				assert(source.config.tools.startsWith("builtin+codex_tui+codex_apps/"));
				if (inventory) assert.equal(source.config.tools, inventory);
				inventory = source.config.tools;
				if (parentTool && role === "before") {
					assert.equal(readFileSync(parentEffect, "utf8").trim(), threadId);
					const t = records.findLast((row) => row.payload?.type === "task_complete");
					assert(t?.payload?.last_agent_message?.includes(parentToken));
				}
				if (parentTool && role === "after") assert.equal(readFileSync(parentEffect, "utf8").trim(), threadId);
			}
			assert.equal(usage.length, parentTool && role === "before" ? 2 : 1);
			record(
				role,
				threadId,
				source.turnId,
				usage.map(({ payload: { usage: r } }) => ({
					inputTokens: r.input_tokens,
					cachedInputTokens: r.cached_input_tokens,
					outputTokens: r.output_tokens,
				})),
			);
			return source;
		};
		const seed = await parent(baseline ? "seed" : "empty", 1);
		if (!baseline) {
			assert(seed.lastRequest.inputTokens < 35000);
			return seed.lastRequest;
		}
		const before = await parent("before", 2);
		const upper = Math.max(baseline.inputTokens, seed.lastRequest.cachedInputTokens);
		assert(
			before.lastRequest.inputTokens > upper &&
				(before.lastRequest.cachedInputTokens - upper) / (before.lastRequest.inputTokens - upper) >= 0.8,
		);
		if (defaults && (before.lastRequest.cachedInputTokens - upper) / (before.lastRequest.inputTokens - upper) < 0.9) {
			log({ ineligible: true, roleSkipped: "first", reason: "insufficient_parent_heat" });
			return;
		}
		const originalCount = events.length;
		const turns = new CodexForkTurns();
		const sideEffect = join(cwd, "tool-" + index);
		writeFileSync(
			join(cwd, "read-marker.sh"),
			[
				"set -eu",
				...(guard ? ['test "$KANBAN_RVF_REVIEWER_SESSION" = 1'] : []),
				'test "$KANBAN_HOT_FORK_SESSION" = 1',
				'test -n "${KANBAN_RUNTIME_PORT-}" && test -n "${KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT-}"',
				'test -z "${KANBAN_TASK_ID-}${KANBAN_HOOK_TASK_ID-}${KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID-}" || exit 23',
				'echo "$CODEX_THREAD_ID" >> tool-' + index,
				"cat marker.txt",
			].join("\n"),
		);
		writeFileSync(join(cwd, "marker.txt"), markerValue);
		const check = async (child) => {
			assert(child.snapshot.childId !== threadId);
			log({
				snapshot: index,
				parent: hash(threadId),
				child: hash(child.snapshot.childId),
				approval: child.snapshot.approval,
				sandbox: child.snapshot.sandbox.type,
			});
			reserveRequests(2);
			const first = await child.send(
				"first",
				"MANAGED_SHELL_CHECK: use exec_command once with command sh ./read-marker.sh in the current directory. Return the original RECALL_KEY value from earlier and the output from the command, nothing else. Do not use other tools.",
			);
			record("first", first.threadId, first.turnId, first.requests);
			assert(!first.compacted && first.requests.length === 2);
			if (verified) {
				assert(child.snapshot.evidence);
				await assert.rejects(child.send("first", "Do not send."), /已登记/);
			}
			const persisted = await readHotForkResult(binding, "capture-" + index, "first");
			assert.deepEqual(persisted, first);
			const called = readFileSync(sideEffect, "utf8").trim() === first.threadId;
			assert(called && first.text.includes(markerValue) && first.text.includes(key));
			assert.equal(events.length, originalCount);
			log({
				parent: hash(threadId),
				child: hash(first.threadId),
				turn: hash(before.turnId),
				recalled: true,
				childTool: true,
				extraIngests: events.length - originalCount,
				evidence: child.snapshot.evidence,
				waitMs: Math.round(child.snapshot.waitMs),
			});
			const after = await parent("after", 3);
			const result = assessCalibration({
				empty: baseline,
				seed: seed.lastRequest,
				before: before.lastRequest,
				after: after.lastRequest,
				first: first.requests[0],
				recalled: true,
			});
			log({control: result.status, coverage:result.read?.coverage, coldTokens:result.read?.coldTokens, relative:result.relative, upper:result.upper});
			assert.equal(result.status, "hit");
			if (index === 1) {
				reserveRequests(1);
				const more = await child.send("continue", "Repeat your last reply. No tools.");
				record("continue", more.threadId, more.turnId, more.requests);
				assert.equal(more.requests.length, 1);
				assert(more.text.includes(key) && more.text.includes(markerValue));
				assert.equal(readFileSync(sideEffect, "utf8").trim(), first.threadId);
				if (guard) {
					const countBeforeGate = events.length;
					const gate = await child.send("verify-gate", "TEST_GATE_DENIAL");
					const denied = gate.text.includes(process.env.HOT_FORK_TEST_DECISION_ID);
					let missing = false;
					try {
						readFileSync(join(cwd, "gated-unexpected"));
					} catch (e) {
						if (e.code === "ENOENT") missing = true;
					}
					assert(denied && missing, "未观察到临时分身决定拦截");
					assert.equal(events.length, countBeforeGate);
					log({ gateDenied: true, noChildIngest: true });
				}
			}
		};
		const run = async (port) => {
			await verifyCompletedTurn(port, before);
			if (disconnect)
				return verifyDisconnect({ endpoint: launch.endpoint, parent: before, observer: port, loopback });
			const host = { ...binding, turns, port, observe: async () => (await readBoundSource(binding)).source };
			const child = await captureForMeasurement(host, "capture-" + index, before, upper);
			try {
				if (defaults) {
					const tools = await readNativeToolProfile(port, child.snapshot.childId, true);
					assert.equal(tools, before.config.tools);
					log({ childInventory: tools });
				}
				await check(child);
			} finally {
				await child.close();
			}
		};
		if (verified) await withCodexTaskHotFork(binding, "capture-" + index, ["tools", "continue"], check);
		else
			await connect(run, {
				socketPath: launch.endpoint.socketPath,
				onNotification: turns.notify,
				onConnectionClosed: turns.close,
				requestTimeoutMs: 30000,
				onServerRequest: binding.handleChildRequest,
			});
	} catch (error) {
		if (!live) console.error(output.replaceAll(/\x1b\[[^a-zA-Z]*[a-zA-Z]/g, "").slice(-450));
		throw error;
	} finally {
		if (term && !closed) {
			term.kill("SIGTERM");
			const kill = setTimeout(() => term.kill("SIGKILL"), 3000);
			await exit;
			clearTimeout(kill);
		}
		await launch.cleanup();
	}
}
try {
	receiver.listen(0, "127.0.0.1");
	await once(receiver, "listening");
	env.KANBAN_RUNTIME_PORT = String(receiver.address().port);
	Object.assign(process.env, env);
	mkdirSync(cwd);
	mkdirSync(codexHome);
	if (otherBinary) {
		mkdirSync(join(root,"bin"));
		symlinkSync(realpathSync(otherBinary),join(root,"bin","codex"));
		env.PATH=join(root,"bin")+":"+env.PATH;
		const standalone=execFileSync("codex",["--version"],{env,cwd,encoding:"utf8"}).trim();
		assert.notEqual(standalone,version);
		log({standalone,bound:version});
	}
	writeFileSync(
		join(cwd, "AGENTS.md"),
		"This synthetic measurement task has no private history. Only use the local marker tool when explicitly requested.\n",
	);
	writeFileSync(
		join(codexHome, "config.toml"),
		"check_for_update_on_startup=false\n[projects." + JSON.stringify(cwd) + ']\ntrust_level="trusted"\n',
	);
	if (live) {
		assert(scratch);
		symlinkSync(join(loginHome, "auth.json"), join(codexHome, "auth.json"));
		const status = spawnSync(binary, ["login", "status"], { env, cwd, encoding: "utf8" });
		assert(status.status === 0 && /ChatGPT/.test(status.stdout + status.stderr));
		mkdirSync(join(scratch, label + "-started"));
	} else writeFileSync(join(codexHome, "auth.json"), '{"OPENAI_API_KEY":"loopback-only"}', { mode: 0o600 });
	log({
		live,
		task,
		verified,
		version,
		model,
		effort: "xhigh",
		mode: "managed-remote-tui",
		policy: "dangerFullAccess/never",
		firstTool: true,
		defaults,
		reuse,
	});
	let baseline;
	if (reuse) {
		const records = readFileSync(join(scratch, "native-tools.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
		const info = records[0];
		assert(info.version === version && info.model === model && info.live && info.defaults && info.task && info.policy==="dangerFullAccess/never");
		assert.equal(records.filter(x=>x.role==="empty").length,1);
		assert(!records.some(x=>x.role==="first"));
		[baseline]=records.find(x=>x.role==="empty").requests;
		inventory=records.find(x=>x.inventory)?.inventory;
		assert(inventory && baseline.inputTokens>0 && baseline.inputTokens<35000);
		log({reusedEmpty:baseline,inventory});
	} else baseline=await trial(null,0);
	for (let i=1; i<= (live&&!verified?3:1); i++) await trial(baseline,i);
	log({ count, spent });
} finally {
	loopback?.close();
	receiver.close();
	rmSync(root, { recursive: true, force: true });
}
