#!/usr/bin/env node
// 合成 Claude TUI：画出与真机同语法的输入框，提交后按 --settings 里的配置触发 UserPromptSubmit / Stop hook，
// 于是运行时能拿到与真实 Claude 相同形状的「已收到」证据。收到的每条消息追加到 received-prompts.jsonl。
// 回合默认很快结束；正文含「保持运行」时，直到工作目录出现 finish-turn 文件才结束。
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
if (args[0] === "agents" && args.includes("--json")) {
	process.stdout.write("[]\n");
	process.exit(0);
}
if (args.includes("--version") || !process.env.KANBAN_TASK_CONVERSATION_SESSION_ID) {
	process.stdout.write("2.1.200 (Claude Code)\n");
	process.exit(0);
}
const valueAfter = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sessionId = valueAfter("--resume") ?? valueAfter("--session-id") ?? randomUUID();
const transcriptPath = path.join(
	process.env.HOME,
	".claude/projects",
	process.cwd().replace(/[^a-zA-Z0-9]/g, "-"),
	`${sessionId}.jsonl`,
);
fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
fs.appendFileSync(transcriptPath, "");
const settings = JSON.parse(fs.readFileSync(valueAfter("--settings"), "utf8"));
const runHooks = (eventName, payload = {}) => {
	for (const { matcher, hooks } of settings.hooks?.[eventName] ?? [])
		if (!matcher || matcher === "*" || payload.source === matcher)
			for (const { command } of hooks)
				spawnSync("/bin/sh", ["-c", command], {
					input: JSON.stringify({
						session_id: sessionId,
						transcript_path: transcriptPath,
						cwd: process.cwd(),
						hook_event_name: eventName,
						...payload,
					}),
					timeout: 15_000,
				});
};
const appendTranscript = (role, text) =>
	fs.appendFileSync(
		transcriptPath,
		`${JSON.stringify({
			type: role,
			uuid: randomUUID(),
			sessionId,
			cwd: process.cwd(),
			timestamp: new Date().toISOString(),
			// 运行时以转录里的真人输入记录作为「已收到」的证据，字段取自真机 2.1.351。
			...(role === "user" ? { promptSource: "typed", origin: { kind: "human" }, userType: "external" } : {}),
			message: { role, content: role === "user" ? text : [{ type: "text", text }] },
		})}\n`,
	);

const history = ["Claude Code（合成）", `会话 ${sessionId.slice(0, 8)}${args.includes("--resume") ? " · 已续接" : ""}`];
let composition = "";
const redraw = () => {
	// 下边框不换行，回上一行才是提示符。按当前 PTY 宽度画框，避免折行改变光标位置。
	const boundary = "\u2500".repeat(Math.max(1, Math.min(60, (process.stdout.columns || 80) - 1)));
	process.stdout.write(
		`\x1b[2J\x1b[H${[...history.slice(-14), "", boundary, `\u276f\u00a0${composition}`, boundary].join("\r\n")}\x1b[1A\r\x1b[${composition.length + 2}C`,
	);
};
process.stdout.on("resize", redraw);
const submit = (text) => {
	composition = "";
	if (!text.trim()) return redraw();
	history.push(`> ${text.replace(/[\r\n]+/g, " ⏎ ").slice(0, 100)}`);
	redraw();
	fs.appendFileSync(
		"received-prompts.jsonl",
		`${JSON.stringify({ text: text.replace(/\r/g, "\n"), pid: process.pid, resumed: args.includes("--resume") })}\n`,
	);
	appendTranscript("user", text.replace(/\r/g, "\n"));
	runHooks("UserPromptSubmit", { prompt: text.replace(/\r/g, "\n") });
	const finishTurn = () => {
		if (text.includes("保持运行") && !fs.existsSync("finish-turn")) return setTimeout(finishTurn, 200);
		appendTranscript("assistant", "已处理");
		history.push("⏺ 已处理");
		runHooks("Stop");
		redraw();
	};
	setTimeout(finishTurn, 500);
};

let pending = "";
let pasted = null;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	pending += chunk;
	while (pending) {
		const marker = pasted === null ? "\x1b[200~" : "\x1b[201~";
		const at = pending.indexOf(marker);
		if (pasted !== null) {
			if (at < 0) return;
			composition += pending.slice(0, at);
			pasted = null;
			pending = pending.slice(at + marker.length);
			continue;
		}
		if (pending.startsWith(marker)) {
			pasted = "";
			pending = pending.slice(marker.length);
			continue;
		}
		if (pending[0] === "\x1b") {
			const sequence = pending.match(/^\x1b(?:\[[0-9;?]*[A-Za-z~]|.)/);
			if (!sequence) return;
			pending = pending.slice(sequence[0].length);
			continue;
		}
		const character = pending[0];
		pending = pending.slice(1);
		if (character === "\r") submit(composition);
		else if (character === "\x03") composition = "";
		else if (character === "\x7f") composition = composition.slice(0, -1);
		else if (character >= " ") composition += character;
	}
	redraw();
});
runHooks("SessionStart", { source: args.includes("--resume") ? "resume" : "startup" });
redraw();
const initialPrompt = args.at(-1);
if (initialPrompt?.startsWith("初始任务")) submit(initialPrompt);
setInterval(() => {}, 1_000);
