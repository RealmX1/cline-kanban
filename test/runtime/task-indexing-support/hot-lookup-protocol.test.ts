import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as binaryResolver from "../../../src/codex-conversation-storage/resolve-preferred-codex-binary";
import { createHotTaskLookup } from "../../../src/task-indexing-support/hot-task-lookup";
import { startHotLookupCodex } from "../../../src/task-indexing-support/hot-task-lookup-codex";

let root: string;
let trace: string;
let lookup: ReturnType<typeof createHotTaskLookup>;
const history = async () => (existsSync(trace) ? (await readFile(trace, "utf8")).trim().split("\n") : []);
const query = (text: string, signal = new AbortController().signal) =>
	lookup.query(
		async () => [
			{
				taskReference: {
					workUnitType: "kanban_board_card",
					workspaceId: "project",
					taskId: "abc12",
					taskIncarnationCreatedAtEpochMs: 1,
				},
				title: "测试任务",
				projectName: "project",
				prompt: "查询资料",
				columnId: "review",
				latestNotificationSummaryText: null,
				latestHookFinalMessage: null,
				claudeAwaySummary: null,
				missingContextParts: [],
			},
		],
		text,
		signal,
		async () => ({ materials: [], missingContextParts: [] }),
	);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "lookup-fixture-"));
	trace = join(root, "events");
	const command = join(root, "fixture.cjs");
	vi.stubEnv("CODEX_HOME", root);
	vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid");
	vi.stubEnv("http_proxy", "http://lower.invalid");
	vi.stubEnv("SSL_CERT_DIR", "fixture-cert-dir");
	vi.stubEnv("EXTRA_ENV_SHOULD_NOT_PASS", "fixture");
	await writeFile(join(root, "auth.json"), "fixture");
	await writeFile(
		command,
		`#!/usr/bin/env node
 const fs=require("node:fs"),path=require("node:path");
 const root=__dirname,auth=path.join(process.env.CODEX_HOME,"auth.json");
 const send=v=>process.stdout.write(JSON.stringify(v)+"\\n");
 const record=v=>fs.appendFileSync(path.join(root,"events"),v+"\\n");
 const model="gpt-6.3-astra";
 const secret="You've hit your usage limit. Try again at PRIVATE_TIME";
 let q="";
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params}=JSON.parse(line);
  if(!id)return;
  record(method);
  const reply=result=>send({id,result});
  const fail=()=>send({id,error:{message:secret}});
  if(fs.existsSync(path.join(root,method.replace("/","-"))))return;
  if(method==="thread/start"){
   if(!fs.lstatSync(auth).isSymbolicLink()||fs.realpathSync(auth)!==fs.realpathSync(path.join(root,"auth.json"))||process.env.HTTPS_PROXY!=="http://proxy.invalid"||process.env.http_proxy!=="http://lower.invalid"||process.env.SSL_CERT_DIR!=="fixture-cert-dir"||process.env.EXTRA_ENV_SHOULD_NOT_PASS)return fail();
   record("owned="+process.env.CODEX_HOME);
   return reply({model,sandbox:{type:"readOnly"},thread:{id:"parent"}});
  }
  if(method==="thread/fork")return reply({model,sandbox:{type:"readOnly"},thread:{id:"child",forkedFromId:"parent"}});
  if(method==="thread/unsubscribe" && /cleanup|quota/.test(q))return fail();
  if(method==="thread/unsubscribe" && q==="lateCancel")return setTimeout(()=>reply({}),250);
  if(method!=="turn/start")return reply({});
  q=JSON.parse(params.input[0].text).question;
  if(q==="rpc")return fail();
  reply({turn:{id:"one"}});
  const event=(method,extra)=>send({method,params:{threadId:"child",turnId:"one",...extra}});
  if(q==="wait")return;
  if(q==="quota"||q==="auth"||q==="lateCancel")return event("turn/completed",{turn:{id:"one",status:"failed",error:{codexErrorInfo:q==="quota"?"usageLimitExceeded":"unauthorized",message:secret}}});
  if(q==="tool")return event("item/started",{item:{type:"commandExecution"}});
  event("item/completed",{item:{type:"plan"}});
  event("item/completed",{item:{type:"contextCompaction"}});
  event("item/completed",{item:{type:"agentMessage",text:JSON.stringify({verdict:"not_found",matches:[]})}});
  event("turn/completed",{turn:{id:"one",status:"completed"}});
 });
`,
		{ mode: 0o700 },
	);
	vi.spyOn(binaryResolver, "resolvePreferredCodexBinary").mockResolvedValue(command);
	lookup = createHotTaskLookup();
});
afterEach(async () => {
	await lookup.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const line of await history()) if (line.startsWith("owned=")) expect(existsSync(line.slice(6))).toBe(false);
	await rm(root, { recursive: true, force: true });
});
it("源文件只链接，缺失时不报路径", async () => {
	await query("ok");
	await lookup.close();
	expect(await readFile(join(root, "auth.json"), "utf8")).toBe("fixture");
	await rm(join(root, "auth.json"));
	await expect(startHotLookupCodex()).rejects.toThrow(/^查卡缺少文件登录，不支持仅钥匙串登录。$/);
});
it.each([
	["quota", "查卡模型暂不可用。"],
	["auth", "查卡模型认证不可用。"],
	["rpc", "查卡执行失败。"],
	["tool", "查卡执行失败。"],
])("固定错误分类，失败不重投，下一次重建 %s", async (q, message) => {
	await expect(query(q)).rejects.toMatchObject({ message });
	const calls = await history();
	expect(calls.filter((x) => x === "turn/start")).toHaveLength(1);
	expect(calls.at(-1)).toBe("thread/unsubscribe");
	expect(calls.includes("turn/interrupt")).toBe(q === "tool");
	expect((await query("ok")).result.candidates).toEqual([]);
	expect((await history()).filter((x) => x === "thread/start")).toHaveLength(2);
});
it("失败后退订期间的取消不能让失效宿主继续复用", async () => {
	const controller = new AbortController();
	const pending = expect(query("lateCancel", controller.signal)).rejects.toThrow("查卡模型认证不可用。");
	await vi.waitFor(async () => expect(await history()).toContain("thread/unsubscribe"), { timeout: 5000 });
	controller.abort();
	await pending;
	await query("ok");
	expect((await history()).filter((x) => x === "thread/start")).toHaveLength(2);
});
it("退订异常不覆盖正确结果", async () => {
	expect((await query("cleanup")).result.answerText).toContain("没找到");
	await query("ok");
	expect((await history()).filter((x) => x === "thread/start")).toHaveLength(2);
});
it("用户取消先中断再退订，之后仍能复用", async () => {
	const c = new AbortController();
	const pending = query("wait", c.signal);
	await vi.waitFor(async () => expect(await history()).toContain("turn/start"), { timeout: 5000 });
	c.abort();
	await expect(pending).rejects.toThrow("取消");
	expect((await history()).slice(-2)).toEqual(["turn/interrupt", "thread/unsubscribe"]);
	await query("ok");
	expect((await history()).filter((x) => x === "thread/start")).toHaveLength(1);
});
it.each(["initialize", "thread/inject_items", "thread/fork", "turn/start", "thread/unsubscribe"])(
	"关闭不等待默认 RPC 超时 %s",
	{ timeout: 10000 },
	async (method) => {
		await writeFile(join(root, method.replace("/", "-")), "");
		const pending = query("ok").catch(() => undefined);
		await vi.waitFor(async () => expect(await history()).toContain(method), { timeout: 5000 });
		await lookup.close();
		await pending;
	},
);
