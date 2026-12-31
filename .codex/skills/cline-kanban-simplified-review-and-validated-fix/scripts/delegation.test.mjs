import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cancelTimedOutSupplement, classifySeatOutcome, delegateInvocation, parseArguments, parseReviewerOutput } from "./launch-rvf-reviewer.mjs";

test("追加中断只撤销同会话同提示的确切回合", async (context) => {
	const root = mkdtempSync(join(tmpdir(), "rvf-cancel-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const command = join(root, "kanban");
	const log = join(root, "calls");
	writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[3] === "get") {
	console.log(JSON.stringify({version:1,id:"same",agent:"agy",nativeId:"original",status:"running",history:[{}, {prompt:"follow-up"}]}));
} else fs.appendFileSync(process.env.CALL_LOG, process.argv.slice(2).join(" ")+"\\n");
`, { mode: 0o700 });
	const env = { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: command, CALL_LOG: log };
	const meta = { seat: "agy", nativeSessionId: "original", delegation: { id: "same" } };
	await assert.rejects(cancelTimedOutSupplement(meta, "other", env), /归属/);
	await assert.rejects(cancelTimedOutSupplement({ ...meta, nativeSessionId: "wrong" }, "follow-up", env), /身份/);
	await cancelTimedOutSupplement(meta, "follow-up", env);
	assert.equal(readFileSync(log, "utf8"), "delegate cancel --id same --turn 2\n");
});

test("追加复核以独立文件传递长文本与前导连字符，沿用原执行", (context) => {
	const root = mkdtempSync(join(tmpdir(), "rvf-delegation-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const { options } = parseArguments(["launch", "--execution-instance", "target"]);
	const meta = { delegation: { key: "key", id: "identity", executionInstance: options["execution-instance"] } };
	const env = { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: "/bound/kanban" };
	const text = "---\n" + "x".repeat(500000);
	const resume = delegateInvocation(root, meta, "supplement", text, env);
	assert.equal(resume.command, env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH);
	assert.deepEqual(resume.args.slice(0, 5), ["delegate", "resume", "--id", "identity", "--prompt-file"]);
	assert.equal(readFileSync(resume.args[5], "utf8"), text);
});

test("委派中断与预检失败保留真实诊断，不将故障回执当作报告", () => {
	const meta = { seat: "claude", delegation: { id: "identity" } };
	const parse = (text) => classifySeatOutcome({ exitCode: 1, parsed: parseReviewerOutput(meta, text, "") });
	assert.equal(parse("").status, "interrupted");
	for (const id of [undefined, "identity"]) {
		const error = "目标未开启接收委派";
		assert.deepEqual(parse(JSON.stringify({ version: 1, id, status: "failed", failure: "unavailable", error })), {
			status: "unavailable", reason: error,
		});
	}
});

test("委派席必须核对原执行身份、原生会话、终态和报告", () => {
	const meta = { seat: "claude", nativeSessionId: "original", delegation: { id: "identity" } };
	const receipt = { version: 1, id: "identity", agent: "claude", nativeId: "original", status: "completed", report: "first" };
	const parse = (overrides) => parseReviewerOutput(meta, JSON.stringify({ ...receipt, ...overrides }), "");
	const status = (values) => classifySeatOutcome({ exitCode: 0, parsed: parse(values) }).status;
	assert.equal(status({}), "delivered");
	assert.equal(status({ status: "failed" }), "interrupted");
	assert.equal(status({ report: "" }), "interrupted");
	assert.throws(() => parse({ id: "other" }), /身份/);
	assert.throws(() => parse({ nativeId: "new" }), /身份/);
	assert.throws(() => parse({ agent: "codex" }), /身份/);
	assert.throws(() => parse({ agent: undefined }), /身份/);
	assert.equal(status({ executionUnconfirmed: true }), "interrupted");
	meta.delegation.executionInstance = "peer";
	const failed = parse({ agent: "claude", status: "failed", report: undefined, error: "目标不可用",
		failure: "unavailable", nativeId: undefined, notStarted: true, requestedExecutionInstance: "peer" });
	assert.equal(failed.notStarted, true);
	assert.equal(failed.unavailable, true);
	assert.equal(failed.completed, false);
	assert.throws(() => parse({ executionInstance: "wrong" }), /身份/);
	assert.equal(status({ requestedExecutionInstance: "peer", executionInstance: "resolved" }), "delivered");
});
