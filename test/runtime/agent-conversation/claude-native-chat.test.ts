import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpConnectionRuntimeHandlers } from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { AcpSessionNotification } from "../../../src/acp-client-session/acp-protocol-boundary";
import {
	createClaudeNativeConversationRuntime,
	getClaudeNativeChatAvailability,
	readBoundClaudeSessionForRecovery,
} from "../../../src/agent-conversation/claude-native-conversation-connection-runtime";
import { createPriorAgentConversationResumption } from "../../../src/core/prior-agent-conversation-resumption";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";

// 仅替换签名程序发现。保留真实 SDK 的帧、持久输入、权限回调和子进程生命周期。
vi.mock("../../../src/agent-conversation/claude-native-chat-cli", () => ({
	resolveClaudeNativeCli: async () => ({ binary: join(String(process.env.HOME), "claude"), version: "2.1.331" }),
}));

const fixture = String.raw`#!/usr/bin/env node
const fs=require("node:fs");
const readline=require("node:readline");
const {randomUUID}=require("node:crypto");
const args=process.argv.slice(2);
const emit=(value)=>process.stdout.write(JSON.stringify(value)+"\n");
const account={email:"user@example.invalid",subscriptionType:"max",tokenSource:"claude.ai",apiProvider:"firstParty"};
if(args[0]==="auth"){
	emit({...account,authMethod:"claude.ai",orgId:fs.existsSync("changed")?"other":"org",loggedIn:!fs.existsSync("logged-out")});
}else if(args[0]==="agents"){
	emit([]);
}else{
	const flag=(key)=>args[args.indexOf(key)+1];
	const session_id=flag(args.includes("--resume")?"--resume":"--session-id");
	let permissionMode=flag("--permission-mode");
	const send=(msg)=>emit({session_id,uuid:randomUUID(),...msg});
	const result=()=>send({type:"result",subtype:"success",is_error:false});
	let delayedInput;
	let exitPlan;
	readline.createInterface({input:process.stdin}).on("line",line=>{
		const msg=JSON.parse(line);
		if(msg.type==="control_request"){
			const r=msg.request;
			if(r.subtype==="set_permission_mode")permissionMode=r.mode;
			emit({type:"control_response",response:{subtype:"success",request_id:msg.request_id,response:r.subtype==="initialize"?{account}:{} }});
			if(r.subtype==="interrupt"){
				if(delayedInput)send({...delayedInput,isReplay:true});
				delayedInput=undefined;
				result();
			}
		}else if(msg.type==="control_response"){
			fs.writeFileSync("answer",JSON.stringify(msg.response.response||{}));
			if(exitPlan){
				const completed=()=>send({type:"user",message:{content:[{type:"tool_result",tool_use_id:"exit",content:"approved"}]}});
				if(exitPlan==="exit-no-status"||exitPlan.startsWith("exit-result-first"))completed();
				if(exitPlan!=="exit-no-status"){
					permissionMode=exitPlan==="exit-result-first-edits"?"acceptEdits":"default";
					send({type:"system",subtype:"status",permissionMode});
				}
				if(exitPlan==="exit-status-first")completed();
				exitPlan=undefined;
			}
			result();
		}else if(msg.type==="user"){
			fs.appendFileSync("inputs",JSON.stringify(msg)+"\n");
			const text=msg.message.content[0].text;
			const apiKeySource=text==="key"?"project":text==="multi"?"none":text==="mixed"?undefined:"oauth";
			send({type:"system",subtype:"init",apiKeySource,cwd:process.cwd(),permissionMode,claude_code_version:"2.1.331"});
			if(text==="drift"){send({type:"system",subtype:"status",permissionMode:"default"});return;}
			if(text==="wrong-session"){send({type:"assistant",session_id:randomUUID(),message:{content:"不应显示"}});return;}
			if(text==="overage"){send({type:"rate_limit_event",rate_limit_info:{status:"allowed",isUsingOverage:true}});return;}
			if(text==="early"){
				delayedInput=msg;
				send({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"started"}}});
				return;
			}
			if(text!=="missing")send({...msg,isReplay:true});
			if(text==="wait")return;
			if(text.startsWith("exit-")){
				exitPlan=text;
				emit({type:"control_request",request_id:randomUUID(),request:{subtype:"can_use_tool",tool_name:"ExitPlanMode",input:{plan:"plan"},tool_use_id:"exit"}});
				return;
			}
			if(text==="ask"||text==="edit"){
				const input=text==="ask"?{questions:[{question:"语言",options:[{label:"中文"},{label:"英文"}]}]}:{command:"pwd"};
				emit({type:"control_request",request_id:randomUUID(),request:{subtype:"can_use_tool",tool_name:text==="ask"?"AskUserQuestion":"Bash",input,tool_use_id:randomUUID()}});
				return;
			}
			const id=randomUUID();
			send({type:"stream_event",event:{type:"message_start",message:{id}}});
			if(text==="multi"||text==="mixed"){
				for(const value of ["A","B"])send({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:value}}});
				send({type:"assistant",message:{id,content:[{type:"text",text:"A"},...(text==="mixed"?[{type:"image"}]:[]),{type:"text",text:"B!"}]}});
				result();
				return;
			}
			send({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"你好"}}});
			send({type:"assistant",message:{id,content:[{type:"text",text:"你好"},{type:"tool_use",id:"call",name:"Edit",input:{file_path:"a",old_string:"x",new_string:"y"}}]}});
			send({type:"user",message:{content:[{type:"tool_result",tool_use_id:"call",content:"done"}]}});
			result();
		}
	});
}
`;

let cwd: string;
let runtime: ReturnType<typeof createClaudeNativeConversationRuntime>;
let updates: AcpSessionNotification["update"][];
let handlers: AcpConnectionRuntimeHandlers;
const launch = () => ({
	taskId: "main",
	taskCreatedAt: 123,
	cwd,
	agentId: "claude" as const,
	permissionMode: "ask_for_every_tool_use" as const,
});
const text = (value: string) => [{ type: "text" as const, text: value }];
const resume = (id: string) => ({
	...launch(),
	observedAgentNativeSessionId: id,
	priorAgentConversationResumption: createPriorAgentConversationResumption("durable_task_conversation_session_resume"),
});
beforeEach(async () => {
	cwd = await realpath(await mkdtemp(join(tmpdir(), "kanban-claude-chat-")));
	vi.stubEnv("HOME", cwd);
	vi.stubEnv("CLAUDE_CONFIG_DIR", join(cwd, ".claude"));
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(cwd, "ledger"));
	for (const key of Object.keys(process.env))
		if (/^(?:ANTHROPIC_|CLAUDE_CODE_|(?:ALL|HTTPS?)_PROXY)/i.test(key)) vi.stubEnv(key, undefined);
	await writeFile(join(cwd, "claude"), fixture, { mode: 0o700 });
	updates = [];
	handlers = {
		onSessionUpdate: (_, n) => updates.push(n.update),
		onConnectionClosed: vi.fn(),
		onPermissionRequest: vi.fn(),
		onElicitationRequest: vi.fn(),
		onNativeMode: vi.fn(),
	};
	runtime = createClaudeNativeConversationRuntime(handlers, "workspace");
});
afterEach(async () => {
	try {
		await runtime.stopTaskConnectionAndConfirmExit("main");
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(cwd, { recursive: true, force: true });
	}
});

describe("Claude Code SDK 原生对话", () => {
	it("使用同一连接连续投递，去重消息增量并关联工具结果，切换模式后保留身份", async () => {
		const c = await runtime.startTaskConnection({ ...launch(), startInPlanMode: true });
		const accepted = vi.fn();
		await expect(c.prompt(text("one"), { eventId: "event", accepted, assertCurrent: vi.fn() })).resolves.toEqual({
			stopReason: "end_turn",
		});
		const firstInput = JSON.parse(await readFile(join(cwd, "inputs"), "utf8"));
		expect(firstInput.uuid).toBeTruthy();
		expect(accepted).toHaveBeenCalledExactlyOnceWith(firstInput.uuid);
		expect(updates.filter((u) => u.sessionUpdate === "agent_message_chunk")).toHaveLength(1);
		expect(updates).toContainEqual(
			expect.objectContaining({
				sessionUpdate: "tool_call",
				toolCallId: "call",
				content: [{ type: "diff", path: "a", oldText: "x", newText: "y" }],
			}),
		);
		expect(updates).toContainEqual(
			expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" }),
		);
		await c.setSessionMode("default");
		await c.prompt(text("two"));
		expect(handlers.onNativeMode).toHaveBeenLastCalledWith("main", "default");
		expect((await readFile(join(cwd, "inputs"), "utf8")).trim().split("\n")).toHaveLength(2);
		expect(await readBoundClaudeSessionForRecovery("workspace", "main", 123)).toBe(c.sessionId);
		expect(await readBoundClaudeSessionForRecovery("workspace", "main", 124)).toBeNull();
		expect(await runtime.stopTaskConnectionAndConfirmExit("main")).toMatchObject({
			rootPid: c.pid,
			rootProcessExitConfirmed: true,
		});
		await expect(runtime.startTaskConnection(resume(randomUUID()))).rejects.toThrow(/匹配/);
		await expect(runtime.startTaskConnection(resume(c.sessionId))).rejects.toThrow(/转录/);
		await expect(runtime.startTaskConnection(launch())).rejects.toThrow(/匹配/);
	});
	it("冷恢复只按绑定 ID 对账，回放历史不重发，并拒绝后台迁出的会话", async () => {
		const first = await runtime.startTaskConnection(launch());
		await first.prompt(text("one"));
		await runtime.stopTaskConnectionAndConfirmExit("main");
		const path = first.transcriptPath;
		if (!path) throw new Error("未记录 Claude 转录归属");
		const input = JSON.parse(await readFile(join(cwd, "inputs"), "utf8"));
		const reply = {
			type: "assistant",
			uuid: randomUUID(),
			message: { role: "assistant", id: "reply", content: [{ type: "text", text: "历史答复" }] },
		};
		await mkdir(dirname(path), { recursive: true });
		const transcript = `${[input, reply].map((m, index) => JSON.stringify({ ...m, sessionId: first.sessionId, cwd, parentUuid: index === 0 ? null : input.uuid, timestamp: new Date().toISOString(), isSidechain: false })).join("\n")}\n`;
		await writeFile(path, transcript);
		updates.length = 0;
		const c = await runtime.startTaskConnection(resume(first.sessionId));
		expect(c.sessionId).toBe(first.sessionId);
		expect(updates.map((u) => u.sessionUpdate)).toEqual(["user_message_chunk", "agent_message_chunk"]);
		expect((await readFile(join(cwd, "inputs"), "utf8")).trim().split("\n")).toHaveLength(1);
		await runtime.stopTaskConnectionAndConfirmExit("main");
		await writeFile(
			path,
			`${transcript + JSON.stringify({ type: "continued-in", continuedInSessionId: randomUUID() })}\n`,
		);
		await expect(runtime.startTaskConnection(resume(c.sessionId))).rejects.toThrow(/后台/);
	});
	it.each(["edit", "ask"])("在实际应答写入后确认 %s 回调", async (action) => {
		const receipts: Promise<boolean>[] = [];
		handlers.onNativeDecision = async (_, decision) => {
			const answer =
				action === "ask"
					? { outcome: "selected" as const, answers: { "0": ["中文"] }, optionId: null }
					: { outcome: "selected" as const, optionId: "allow" };
			await decision.claim(answer);
			if (decision.replyWritten) receipts.push(decision.replyWritten);
			return answer;
		};
		const c = await runtime.startTaskConnection(launch());
		await c.prompt(text(action));
		expect(await Promise.all(receipts)).toEqual([true]);
		expect(JSON.parse(await readFile(join(cwd, "answer"), "utf8"))).toMatchObject({
			behavior: "allow",
			updatedInput: action === "ask" ? { answers: { 语言: "中文" } } : { command: "pwd" },
		});
	});
	it.each([
		["auto_approve_file_edits_only", "acceptEdits", "exit-default"],
		["bypass_all_permission_prompts", "bypassPermissions", "exit-no-status"],
		["auto_approve_file_edits_only", "acceptEdits", "exit-result-first"],
		["bypass_all_permission_prompts", "bypassPermissions", "exit-result-first-edits"],
		["bypass_all_permission_prompts", "bypassPermissions", "exit-status-first"],
	] as const)("批准退出 Plan 仅在会话内恢复 %s 至 %s，兼容 %s", async (permissionMode, mode, action) => {
		handlers.onNativeDecision = async (_, decision) => {
			const answer = { outcome: "selected" as const, optionId: "allow" };
			await decision.claim(answer);
			return answer;
		};
		const c = await runtime.startTaskConnection({ ...launch(), permissionMode, startInPlanMode: true });
		await c.prompt(text(action));
		expect(JSON.parse(await readFile(join(cwd, "answer"), "utf8"))).toMatchObject({
			behavior: "allow",
			updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
		});
		expect(handlers.onNativeMode).toHaveBeenLastCalledWith("main", "default");
		expect(handlers.onNativeMode).toHaveBeenCalledTimes(2);
		expect(await c.prompt(text("next"))).toEqual({ stopReason: "end_turn" });
		await expect(c.prompt(text("drift"))).rejects.toThrow(/已停止/);
	});
	it.each(["multi", "mixed"])("同一消息多块增量只输出一次，补齐未流式部分 %s", async (value) => {
		const c = await runtime.startTaskConnection(launch());
		await c.prompt(text(value));
		const rendered = updates
			.flatMap((u) =>
				u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : [],
			)
			.join("");
		expect(rendered.replace("[图片]", "")).toBe("AB!");
		expect(rendered.includes("[图片]")).toBe(value === "mixed");
	});
	it("取消前未确认送达，迟到回放不撤销人工核对入口，放弃后才可再发", async () => {
		let started!: () => void;
		const received = new Promise<void>((resolve) => {
			started = resolve;
		});
		let proceed!: () => void;
		const waiting = new Promise<void>((resolve) => {
			proceed = resolve;
		});
		let resolved!: () => void;
		const settled = new Promise<void>((resolve) => {
			resolved = resolve;
		});
		handlers.onSessionUpdate = () => started();
		const accepted = vi.fn();
		const abandoned = vi.fn();
		handlers.onNativeReceiptAbandoned = abandoned;
		const present = vi.fn();
		handlers.onNativeDecision = async (_, decision) => {
			present(decision);
			await waiting;
			const answer = { outcome: "selected" as const, optionId: "abandon" };
			await decision.claim(answer);
			resolved();
			return answer;
		};
		const c = await runtime.startTaskConnection(launch());
		const turn = c.prompt(text("early"), { eventId: "early", accepted, assertCurrent: vi.fn() });
		await received;
		await c.cancel();
		expect(await turn).toEqual({ stopReason: "cancelled" });
		expect(present).toHaveBeenCalledWith(expect.objectContaining({ local: true }));
		c.notifyReadyForInput?.();
		await c.cancel();
		expect(present).toHaveBeenCalledOnce();
		expect(accepted).not.toHaveBeenCalled();
		await expect(c.prompt(text("duplicate"))).rejects.toThrow();
		proceed();
		await settled;
		expect(abandoned).toHaveBeenCalledWith("main", "early", c.sessionId);
		expect(await readFile(join(cwd, "inputs"), "utf8")).not.toContain("duplicate");
		expect(await c.prompt(text("next"))).toEqual({ stopReason: "end_turn" });
	});
	it("一次绑定写入失败不会污染后续写入或留下活进程归属", async () => {
		const c = await runtime.startTaskConnection(launch());
		vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockRejectedValueOnce(new Error("模拟落盘失败"));
		await expect(c.prompt(text("not sent"))).rejects.toThrow("模拟落盘失败");
		await expect(readFile(join(cwd, "inputs"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await c.prompt(text("next"))).toEqual({ stopReason: "end_turn" });
		await runtime.stopTaskConnectionAndConfirmExit("main");
		await expect(runtime.startTaskConnection(resume(c.sessionId))).rejects.toThrow(/转录/);
	});
	it("交付前执行代次失效时不再写入回滚状态，也不遮蔽门禁错误", async () => {
		let current = true;
		const c = await runtime.startTaskConnection({ ...launch(), isRuntimeSessionIncarnationCurrent: () => current });
		const save = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");
		const assertCurrent = vi
			.fn()
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				current = false;
				throw new Error("代次取消");
			});
		await expect(c.prompt(text("cancelled"), { eventId: "stale", accepted: vi.fn(), assertCurrent })).rejects.toThrow(
			"代次取消",
		);
		expect(save).toHaveBeenCalledOnce();
		await expect(readFile(join(cwd, "inputs"))).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("中断只结束当前回合，随后可继续输入", async () => {
		const c = await runtime.startTaskConnection(launch());
		let accepted!: () => void;
		const waiting = new Promise<void>((resolve) => {
			accepted = resolve;
		});
		const turn = c.prompt(text("wait"), { accepted, assertCurrent: vi.fn(), eventId: "one" });
		await waiting;
		await expect(c.prompt(text("overlap"))).rejects.toThrow(/上一条/);
		await c.cancel();
		expect(await turn).toEqual({ stopReason: "cancelled" });
		expect(await c.prompt(text("next"))).toEqual({ stopReason: "end_turn" });
	});
	it("回执不明时不重发、不自动开始下一轮", async () => {
		const abandoned = vi.fn();
		handlers.onNativeReceiptAbandoned = abandoned;
		let decide!: () => void;
		const resolved = new Promise<void>((resolve) => {
			decide = resolve;
		});
		handlers.onNativeDecision = async (_, decision) => {
			const answer = { outcome: "selected" as const, optionId: "abandon" };
			await decision.claim(answer);
			decide();
			return answer;
		};
		const c = await runtime.startTaskConnection(launch());
		await expect(
			c.prompt(text("missing"), { eventId: "pending", assertCurrent: vi.fn(), accepted: vi.fn() }),
		).rejects.toThrow(/回执/);
		await expect(c.prompt(text("duplicate"))).rejects.toThrow(/送达/);
		c.notifyReadyForInput?.();
		await resolved;
		expect(abandoned).toHaveBeenCalledWith("main", "pending", c.sessionId);
		expect(await readFile(join(cwd, "inputs"), "utf8")).not.toContain("duplicate");
		await expect(c.prompt(text("manual"))).resolves.toEqual({ stopReason: "end_turn" });
	});
	it.each(["wrong-session", "overage", "key"])("拒绝继续处理 %s 的事件和输入", async (textValue) => {
		const c = await runtime.startTaskConnection(launch());
		await expect(c.prompt(text(textValue))).rejects.toThrow(/已停止/);
		expect(updates).toEqual([]);
		await expect(c.prompt(text("unexpected"))).rejects.toThrow(/停止/);
		expect(await readFile(join(cwd, "inputs"), "utf8")).not.toContain("unexpected");
	});
	it("非订阅登录、账号变更及项目指定认证代理均不发送", async () => {
		expect(await getClaudeNativeChatAvailability(cwd)).toBeNull();
		const c = await runtime.startTaskConnection(launch());
		await writeFile(join(cwd, "changed"), "");
		await expect(c.prompt(text("not sent"))).rejects.toThrow(/账号/);
		await expect(readFile(join(cwd, "inputs"))).rejects.toMatchObject({ code: "ENOENT" });
		await writeFile(join(cwd, "logged-out"), "");
		expect(await getClaudeNativeChatAvailability(cwd)).toMatch(/登录/);
		await mkdir(join(cwd, ".claude"), { recursive: true });
		await writeFile(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: "unavailable" }));
		expect(await getClaudeNativeChatAvailability(cwd)).toMatch(/代理/);
	});
});
