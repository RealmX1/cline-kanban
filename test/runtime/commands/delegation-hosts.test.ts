import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	discoverHost,
	executeProcess,
	hostEnvironment,
	parseHostReport,
	runHost,
} from "../../../src/external-delegation/hosts";
import { createTempDir } from "../../utilities/temp-dir";

afterEach(() => {
	vi.unstubAllEnvs();
});
function setup() {
	const home = createTempDir("delegation-hosts-").path;
	const owner = join(home, "owner");
	const cwd = join(home, ".cline", "kanban", "external-delegation", "run", "candidate");
	for (const path of [owner, cwd, join(home, ".ssh")]) mkdirSync(path, { recursive: true });
	vi.stubEnv("HOME", home);
	vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
	writeFileSync(join(owner, "source"), "owner");
	writeFileSync(join(cwd, "source"), "frozen");
	writeFileSync(join(home, ".ssh", "secret"), "private");
	writeFileSync(join(home, ".cline", "kanban", "state"), "private");
	return { cwd, owner, home };
}

it("只转发对应宿主所需认证，不向工作区命令转发", () => {
	vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "fixture");
	vi.stubEnv("OPENAI_API_KEY", "fixture");
	expect(hostEnvironment("claude").CLAUDE_CODE_OAUTH_TOKEN).toBe("fixture");
	expect(hostEnvironment("claude").OPENAI_API_KEY).toBeUndefined();
	expect(hostEnvironment("codex").OPENAI_API_KEY).toBe("fixture");
	expect(hostEnvironment().OPENAI_API_KEY).toBeUndefined();
	expect(hostEnvironment().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
});
it("未登录的 Claude 不报告模型能力", async () => {
	const { home } = setup();
	writeFileSync(join(home, "claude"), "#!/bin/sh\necho '{\"loggedIn\":false}'", { mode: 0o700 });
	expect(await discoverHost("claude")).toMatchObject({ available: false, models: [] });
});
it("非零退出保留工具原始输出", async () => {
	const { cwd } = setup();
	await expect(
		executeProcess("/bin/sh", ["-c", "printf reason;exit 2"], cwd, new AbortController().signal),
	).rejects.toMatchObject({ raw: "reason" });
});
it("容忍警告和跨行数组，且拒绝被拒动作的半截结果", () => {
	expect(
		parseHostReport("claude", 'warning\n[\n{"type":"result","subtype":"success","result":"ok"}\n]'),
	).toMatchObject({ report: "ok" });
	expect(() =>
		parseHostReport(
			"agy",
			'{"event":"result","result":{"status":"SUCCESS","response":"ok","denied_actions":["write"]}}',
		),
	).toThrow("拒绝");
});
it.each(["claude", "kimi"] as const)("失败的 %s 无尾换行，仍保留协议中的会话身份", async (agent) => {
	const { cwd, owner, home } = setup();
	const event =
		agent === "claude"
			? { type: "result", is_error: true, session_id: "session" }
			: { role: "meta", error_message: "failed", sessionId: "session" };
	writeFileSync(join(home, agent), `#!/bin/sh\nprintf '%s' '${JSON.stringify(event)}'\nexit 3\n`, { mode: 0o700 });
	const onNativeId = vi.fn();
	await expect(
		runHost(
			{ agent, available: true, models: [] },
			{ owner, cwd, write: false, prompt: "test", onNativeId },
			new AbortController().signal,
		),
	).rejects.toThrow();
	expect(onNativeId).toHaveBeenCalledWith("session");
});

it.each(["agy", "kimi"] as const)("大材料不进入 %s argv，允许 realpath 但禁止越界", async (agent) => {
	const { cwd, owner, home } = setup();
	writeFileSync(
		join(home, agent),
		`#!/usr/bin/env node
const fs=require("node:fs"),assert=require("node:assert");
fs.realpathSync(process.cwd());
for(const p of ["owner/source",".ssh/secret",".cline/kanban/state"])assert.throws(()=>fs.readFileSync(process.env.HOME+"/"+p));
assert.throws(()=>fs.writeFileSync("source","bad"));
assert.throws(()=>fs.writeFileSync(process.env.HOME+"/bad","bad"));
const name=fs.readdirSync(".").find(x=>x.startsWith(".delegation-"));
assert(process.argv.at(-1).includes(name));
assert.equal(fs.readFileSync(name,"utf8").length,1024*1024);
if("${agent}"==="kimi"){
assert.equal(process.env.KIMI_CLI_NO_AUTO_UPDATE,"1");
assert.equal(process.env.KIMI_CODE_TRUST_WORKSPACE,"1");
}else{
assert(!process.argv.includes("--sandbox"));
assert(JSON.parse(process.argv[process.argv.indexOf("--settings")+1]).trustedWorkspaces.includes(process.cwd()));
}
process.stdout.write(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"ok"},role:"assistant",content:"ok"}));
`,
		{ mode: 0o700 },
	);
	const result = await runHost(
		{ agent, available: true, models: [] },
		{ owner, cwd, write: false, prompt: "x".repeat(1024 * 1024) },
		new AbortController().signal,
	);
	expect(result.report).toBe("ok");
	expect(readdirSync(cwd)).toEqual(["source"]);
	expect(readFileSync(join(owner, "source"), "utf8")).toBe("owner");
});

it.each([false, true])("Claude 保留原认证且只放行当前候选转录，自定义目录 %s", async (custom) => {
	const { cwd, owner, home } = setup();
	const state = join(home, custom ? "custom" : ".claude");
	if (custom) vi.stubEnv("CLAUDE_CONFIG_DIR", state);
	else vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
	vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "fixture");
	mkdirSync(join(state, "projects", "other"), { recursive: true });
	writeFileSync(join(state, "projects", "other", "transcript"), "secret");
	writeFileSync(
		join(home, "claude"),
		`#!/usr/bin/env node
const fs=require("node:fs"),assert=require("node:assert");
const state=process.env.CLAUDE_CONFIG_DIR||process.env.HOME+"/.claude";
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN,"fixture");
const secret=state+"/projects/other/transcript";
assert.throws(()=>fs.readFileSync(secret));
assert.throws(()=>fs.writeFileSync(secret,"bad"));
const dir=state+"/projects/"+process.cwd().replace(/[^a-zA-Z0-9]/gu,"-");
fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(dir+"/own","own");
process.stdout.write(JSON.stringify({type:"result",subtype:"success",result:"ok"}));
`,
		{ mode: 0o700 },
	);
	expect(
		(
			await runHost(
				{ agent: "claude", available: true, models: [] },
				{ owner, cwd, write: false, prompt: "test" },
				new AbortController().signal,
			)
		).report,
	).toBe("ok");
});
