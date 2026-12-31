import { isCodexConversationWithoutPersistedTranscript } from "../src/commands/hook-events/agent-native-conversation-session-identity-extraction.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";

// 新控制端将工具放在 developer 的 additional_tools 里。消息正文提到名字不等于实际声明。
export function modelPrefix(body) {
	const tools =
		body.tools ??
		body.input.filter((x) => x.type === "additional_tools" && x.role === "developer").flatMap((x) => x.tools);
	const instructions =
		body.instructions ??
		body.input.filter((x) => x.type === "message" && x.role === "developer").map((x) => x.content);
	if (!tools?.length || !instructions?.length) throw Error("missing tools or instructions");
	return { tools, instructions };
}
export function declaresTool(body, name) {
	const { tools } = modelPrefix(body);
	return tools.some(
		(tool) =>
			tool.name === name ||
			(tool.type === "namespace" &&
				tool.name === "functions" &&
				tool.tools.some(
					(entry) =>
						entry.name === "exec" &&
						entry.description.includes("### `" + name + "`\n") &&
						entry.description.includes("declare const tools: { " + name + "("),
				)),
	);
}

// 缺失的键不能充当相等证据。仅记录两次请求是否走同一缓存键，不输出键的值。
export function sameCacheKey(a, b) {
	if (![a, b].every((input) => typeof input?.prompt_cache_key === "string" && input.prompt_cache_key.trim()))
		return null;
	return a.prompt_cache_key === b.prompt_cache_key;
}

export async function fixture() {
	let n = 0;
	const control = {};
	const replies = new WeakMap();
	const hooks = [],
		inputs = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		if (req.url.startsWith("/hook/")) {
			const data = JSON.parse(raw);
			hooks.push({
				name: req.url.slice(6),
				thread: data.session_id,
				isolated: isCodexConversationWithoutPersistedTranscript({
					sourceAgentId: "codex",
					transcriptPath: data.transcript_path,
				}),
			});
			try {
				await control.onHook?.(hooks.at(-1));
			} catch (e) {
				control.error = e;
			} finally {
				res.end("{}");
			}
			return;
		}
		if (!req.url.endsWith("/responses") || ++n > 40) {
			res.writeHead(404).end();
			return;
		}
		const body = JSON.parse(raw);
		inputs.push(body);
		const text = JSON.stringify(body.input);
		const key = text.match(/RECALL_KEY=([a-f0-9-]+)/)?.[1];
		const last = body.input.at(-1);
		const call =
			JSON.stringify(last).includes("Use fixture_read") ||
			(text.includes("TWICE") &&
				last.type === "function_call_output" &&
				JSON.stringify(last).includes("PARENT_RETURN_1"));
		const hold = control.hold && last.role === "user";
		if (hold && JSON.stringify(last).includes("TEST_HOLD_CHILD")) {
			await control.hold();
			if (res.destroyed) return;
		}
		const startTerminal = hold && JSON.stringify(last).includes("TEST_ISOLATED_CHILD_TERMINAL");
		const managed = text.includes("MANAGED_SHELL_CHECK");
		const parentTool = last.role === "user" && JSON.stringify(last).includes("PARENT_SHELL_CHECK");
		const nextParentTool =
			control.holdParentTools === "in-flight" &&
			last.type === "function_call_output" &&
			last.output.includes("WAIT_NEXT_PARENT");
		const paired = last.role === "user" && JSON.stringify(last).match(/PAIRED_([01])\b/)?.[1];
		const autoSeed = last.role === "user" && JSON.stringify(last).includes("AUTO_COMPACT_BEGIN");
		const result = autoSeed
			? "AUTO_OLD_REPLY"
			: managed && JSON.stringify(last).includes("Repeat your last")
				? [key, body.input.findLast((x) => x.type === "function_call_output")?.output].join(" ")
				: managed && last.type === "function_call_output"
					? [key, last.output].join(" ")
					: text.includes("Repeat your last")
						? body.input.find((x) => x.type === "function_call_output")?.output
						: last.type === "function_call_output"
							? last.output
							: (key ?? "OK");
		let cmd =
			last.role === "user" && JSON.stringify(last).includes("TEST_GATE_DENIAL")
				? 'printf "git commit" > gated-unexpected'
				: startTerminal
					? "sleep 45"
					: parentTool
						? "sh ./parent-marker.sh"
						: last.role === "user" && JSON.stringify(last).includes("MANAGED_SHELL_CHECK")
							? "sh ./read-marker.sh"
							: JSON.stringify(last).includes("Run cat fixture.txt")
								? "cat fixture.txt"
								: JSON.stringify(last).includes("ATTEMPT_WRITE")
									? "echo bad > should-not-exist"
									: null;
		if (parentTool && control.holdParentTools) cmd = "sh ./parent-marker.sh 0";
		if (nextParentTool) cmd = "sh ./parent-marker.sh 1";
		if (paired && cmd === "sh ./read-marker.sh") cmd += " " + paired;
		if (cmd && !declaresTool(body, "exec_command")) throw Error("missing exec_command");
		if (!cmd && call && !declaresTool(body, "fixture_read")) throw Error("missing fixture_read");
		const item = cmd
			? {
					id: "fc_" + n,
					type: "function_call",
					name: "exec_command",
					call_id: "c" + n,
					arguments: JSON.stringify({
						cmd,
						...(startTerminal ? { yield_time_ms: 100 } : {}),
						...(control.holdParentTools && (parentTool || nextParentTool) ? { yield_time_ms: 25000 } : {}),
					}),
					status: "completed",
				}
			: call
				? {
						id: "fc_" + n,
						type: "function_call",
						name: "fixture_read",
						call_id: "c" + n,
						arguments: "{}",
						status: "completed",
					}
				: {
						id: "msg_" + n,
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: JSON.stringify(result), annotations: [] }],
					};
		const seedInput = control.reportedSeedTokens ?? 20000;
		const inputTokens =
			control.reportedParentToolTokens && last.type === "function_call_output" && !managed
				? control.reportedParentToolTokens
				: autoSeed
					? seedInput
					: key
						? 42000 + n
						: 10000;
		const response = {
			id: "resp_" + n,
			object: "response",
			created_at: Math.floor(Date.now() / 1000),
			status: "completed",
			model: body.model,
			output: [item],
			usage: {
				input_tokens: inputTokens,
				input_tokens_details: {
					cached_tokens:
						key &&
						body.input
							.slice(body.input.findIndex((x) => JSON.stringify(x).includes("RECALL_KEY=")))
							.some((item) => item.role === "assistant")
							? 41950
							: 0,
				},
				output_tokens: 5,
				total_tokens: inputTokens + 5,
			},
		};
		if (parentTool && control.holdParentTools === "parallel") {
			response.output.push({
				...item,
				id: item.id + "_second",
				call_id: item.call_id + "_second",
				arguments: JSON.stringify({ cmd: "sh ./parent-marker.sh 1", yield_time_ms: 25000 }),
			});
		}
		replies.set(body, response);
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const [type, fields] of [
			["response.created", { response: { ...response, status: "in_progress", output: [] } }],
			...response.output.map((item, output_index) => ["response.output_item.done", { output_index, item }]),
			["response.completed", { response }],
		]) {
			res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
		}
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = "http://127.0.0.1:" + server.address().port;
	const config = [
		'model_provider="loopback"',
		'model_providers.loopback={name="fixture",base_url="' +
			url +
			'/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}',
		"features.hooks=true",
	];
	const entries = [];
	for (const event of [
		"SessionStart",
		"UserPromptSubmit",
		"PreToolUse",
		"PostToolUse",
		"Stop",
		"PreCompact",
		"PostCompact",
	]) {
		const command = "/usr/bin/curl -fsS --max-time 3 --data-binary @- " + url + "/hook/" + event;
		const name = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
		const hash = createHash("sha256")
			.update(JSON.stringify({ event_name: name, hooks: [{ async: false, command, timeout: 4, type: "command" }] }))
			.digest("hex");
		config.push("hooks." + event + '=[{hooks=[{type="command",command=' + JSON.stringify(command) + ",timeout=4}]}]");
		entries.push('"/<session-flags>/config.toml:' + name + ':0:0"={trusted_hash="sha256:' + hash + '"}');
	}
	config.push("hooks.state={" + entries.join(",") + "}");
	return Object.assign(control, {
		inputs,
		replies,
		hooks,
		flags: config.flatMap((v) => ["-c", v]),
		close: () => server.close(),
	});
}
