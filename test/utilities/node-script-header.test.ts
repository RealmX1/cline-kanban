import { execFileSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nodeScriptHeader } from "./node-script-header";
import { createTempDir } from "./temp-dir";

it("短路径保留直接入口，拒绝多行解释器路径", () => {
	expect(nodeScriptHeader("/usr/bin/node")).toBe("#!/usr/bin/node");
	expect(() => nodeScriptHeader("/bin/bad\npath")).toThrow(/换行符/);
});

it.skipIf(process.platform === "win32")("过长的无空格路径通过 shell 启动", () => {
	expect(nodeScriptHeader(`/${"deep/".repeat(60)}node`)).toMatch(/^#!\/bin\/sh\n/);
});

it.skipIf(process.platform === "win32").each([
	["fixture.cjs", "(() => process.stdout.write(JSON.stringify(process.argv.slice(1))))();"],
	["fake cli.mjs", "import process from 'node:process'; process.stdout.write(JSON.stringify(process.argv.slice(1)));"],
	["fake-agent", "import process from 'node:process'; process.stdout.write(JSON.stringify(process.argv.slice(1)));"],
])("Node 路径含空格和单引号且 PATH 为空时保留 %s 脚本名与参数", (name, source) => {
	const { path, cleanup } = createTempDir("node script ");
	try {
		const binary = join(path, "user's node");
		symlinkSync(process.execPath, binary);
		const script = join(path, name);
		writeFileSync(script, `${nodeScriptHeader(binary)}\n${source}`, { mode: 0o755 });
		const args = ["--help", "two words", "", "$HOME", "*"];
		const output = execFileSync(script, args, { env: { PATH: "" }, encoding: "utf8" });
		expect(JSON.parse(output)).toEqual([script, ...args]);
	} finally {
		cleanup();
	}
});
